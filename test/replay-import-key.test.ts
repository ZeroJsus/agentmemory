import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerReplayFunctions } from "../src/functions/replay.js";
import { KV } from "../src/state/schema.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  const setCalls: Array<{ scope: string; key: string | undefined; value: any }> = [];
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, value: T): Promise<T> => {
      setCalls.push({ scope, key, value });
      if (!store.has(scope)) store.set(scope, new Map());
      // Mirror the engine: a state::set with key=undefined fails. We
      // surface this via setCalls so the test can assert key !== undefined.
      if (key === undefined) {
        throw new Error("missing field `key`");
      }
      store.get(scope)!.set(key, value);
      return value;
    },
    delete: async (scope: string, key: string) => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> =>
      Array.from(store.get(scope)?.values() ?? []) as T[],
    getSetCalls: () => setCalls,
  };
}

function mockSdk(kv: ReturnType<typeof mockKV>) {
  const fns = new Map<string, Function>();
  return {
    registerFunction: (id: string, handler: Function) => fns.set(id, handler),
    registerTrigger: () => {},
    trigger: async (
      idOrInput: string | { function_id: string; payload?: unknown },
      data?: unknown,
    ) => {
      const id =
        typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload =
        typeof idOrInput === "string" ? data : (idOrInput as any).payload;
      const fn = fns.get(id);
      if (!fn) return { success: true };
      return fn(payload);
    },
    _kv: kv,
  } as any;
}

describe("import-jsonl re-key on parsed.sessionId (#775)", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "replay-import-key-"));
  });

  function writeFixture(sessionId: string, ts = "2026-04-17T10:00:00.000Z") {
    const dir = join(tmpRoot, "proj");
    rmSync(dir, { recursive: true, force: true });
    require("node:fs").mkdirSync(dir, { recursive: true });
    const lines = [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId,
        timestamp: ts,
        cwd: tmpRoot,
        message: {
          role: "user",
          content: [{ type: "text", text: "hello" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        sessionId,
        timestamp: ts,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "world" }],
        },
      }),
    ];
    writeFileSync(join(dir, `${sessionId}.jsonl`), lines.join("\n") + "\n");
  }

  it("re-imports a session whose stored row is missing the `id` field without aborting the batch", async () => {
    writeFixture("sess-no-id");
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);

    // Seed an existing session row that is MISSING `id` — the
    // pre-fix code would re-key on `existing.id` (undefined) and
    // throw `missing field \`key\``, aborting the whole import.
    await kv.set(KV.sessions, "sess-no-id", {
      project: "proj",
      cwd: tmpRoot,
      startedAt: "2026-04-17T09:00:00Z",
      endedAt: "2026-04-17T09:30:00Z",
      status: "completed",
      observationCount: 2,
      tags: [],
    });

    const result = (await sdk.trigger("mem::replay::import-jsonl", {
      path: tmpRoot,
    })) as { success: boolean; imported?: number; error?: string };

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);

    const undefinedKeyWrites = kv
      .getSetCalls()
      .filter((c) => c.scope === KV.sessions && c.key === undefined);
    expect(undefinedKeyWrites.length).toBe(0);

    const sessionWrites = kv
      .getSetCalls()
      .filter((c) => c.scope === KV.sessions && c.key === "sess-no-id");
    expect(sessionWrites.length).toBeGreaterThan(0);
    // The handler also backfills the missing id field so future reads
    // are well-formed.
    expect((sessionWrites.at(-1)!.value as any).id).toBe("sess-no-id");
  });

  it("fresh import (no existing row) still writes session keyed by parsed.sessionId", async () => {
    writeFixture("sess-fresh");
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);

    const result = (await sdk.trigger("mem::replay::import-jsonl", {
      path: tmpRoot,
    })) as { success: boolean; imported?: number };

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    const sessionWrites = kv
      .getSetCalls()
      .filter((c) => c.scope === KV.sessions && c.key === "sess-fresh");
    expect(sessionWrites.length).toBe(1);
  });

  it("imports Codex JSONL sessions into compressed replay observations", async () => {
    const dir = join(tmpRoot, "codex");
    require("node:fs").mkdirSync(dir, { recursive: true });
    const fixture = readFileSync(
      join(__dirname, "fixtures/jsonl/codex.jsonl"),
      "utf-8",
    );
    writeFileSync(join(dir, "codex.jsonl"), fixture);

    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);

    const result = (await sdk.trigger("mem::replay::import-jsonl", {
      path: dir,
    })) as {
      success: boolean;
      imported?: number;
      sessionIds?: string[];
      observations?: number;
    };

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(result.sessionIds).toEqual(["codex-session-1"]);
    expect(result.observations).toBe(6);

    const session = await kv.get<any>(KV.sessions, "codex-session-1");
    expect(session).toMatchObject({
      id: "codex-session-1",
      project: "codex-repo",
      cwd: "/Users/alice/codex-repo",
      status: "completed",
      observationCount: 6,
      firstPrompt: "Run the replay tests",
    });

    const compressed = await kv.list<any>(KV.observations("codex-session-1"));
    expect(compressed).toHaveLength(6);
    expect(compressed.some((obs) => obs.narrative.includes("Run the replay tests"))).toBe(true);
    expect(compressed.some((obs) => obs.narrative.includes("PASS test/replay.test.ts"))).toBe(true);

    const crystals = await kv.list<any>(KV.crystals);
    expect(crystals).toHaveLength(1);
    expect(crystals[0]).toMatchObject({
      sessionId: "codex-session-1",
      project: "codex-repo",
    });
  });

  it("filters imported Codex sessions by projectPath", async () => {
    const dir = join(tmpRoot, "codex-filtered");
    require("node:fs").mkdirSync(dir, { recursive: true });
    const fixture = readFileSync(
      join(__dirname, "fixtures/jsonl/codex.jsonl"),
      "utf-8",
    );
    writeFileSync(join(dir, "codex-match.jsonl"), fixture);
    writeFileSync(
      join(dir, "codex-other.jsonl"),
      fixture
        .replaceAll("codex-session-1", "codex-session-2")
        .replaceAll("/Users/alice/codex-repo", "/Users/alice/other-repo")
        .replaceAll("codex-repo", "other-repo"),
    );

    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);

    const result = (await sdk.trigger("mem::replay::import-jsonl", {
      path: dir,
      projectPath: "/Users/alice/codex-repo",
    })) as {
      success: boolean;
      imported?: number;
      filtered?: number;
      sessionIds?: string[];
      observations?: number;
    };

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    expect(result.filtered).toBe(1);
    expect(result.sessionIds).toEqual(["codex-session-1"]);
    expect(result.observations).toBe(6);
    expect(await kv.get<any>(KV.sessions, "codex-session-1")).toBeTruthy();
    expect(await kv.get<any>(KV.sessions, "codex-session-2")).toBeNull();
  });
});
