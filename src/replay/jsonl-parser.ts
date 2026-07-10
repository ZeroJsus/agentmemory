import type { HookType, RawObservation } from "../types.js";
import { generateId } from "../state/schema.js";

interface JsonlEntry {
  type?: string;
  uuid?: string;
  sessionId?: string;
  session_id?: string;
  timestamp?: string;
  cwd?: string;
  message?: {
    role?: string;
    content?: unknown;
  };
  payload?: unknown;
  toolUseResult?: unknown;
  [k: string]: unknown;
}

export interface ParsedTranscript {
  sessionId: string;
  project: string;
  cwd: string;
  startedAt: string;
  endedAt: string;
  observations: RawObservation[];
}

function deriveProject(cwd: string): string {
  if (!cwd) return "unknown";
  const parts = cwd.split("/").filter(Boolean);
  return parts[parts.length - 1] || "unknown";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseJsonish(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.text === "string") {
      parts.push(entry.text);
    }
  }
  return parts.join("\n");
}

function outputValue(output: unknown): unknown {
  const parsed = parseJsonish(output);
  const record = asRecord(parsed);
  if (record && typeof record["output"] === "string") return record["output"];
  return parsed;
}

function isFailureOutput(output: unknown): boolean {
  const parsed = parseJsonish(output);
  const record = asRecord(parsed);
  if (!record) return false;
  if (record["is_error"] === true || record["isError"] === true) return true;
  if (record["error"] !== undefined) return true;
  const exitCode = record["exit_code"] ?? record["exitCode"];
  if (typeof exitCode === "number" && exitCode !== 0) return true;
  const metadata = asRecord(record["metadata"]);
  const metadataExitCode = metadata?.["exit_code"] ?? metadata?.["exitCode"];
  return typeof metadataExitCode === "number" && metadataExitCode !== 0;
}

function extractToolUses(content: unknown): Array<{ id: string; name: string; input: unknown }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ id: string; name: string; input: unknown }> = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.type === "tool_use") {
      out.push({
        id: typeof entry.id === "string" ? entry.id : "",
        name: typeof entry.name === "string" ? entry.name : "unknown",
        input: entry.input,
      });
    }
  }
  return out;
}

function extractToolResults(content: unknown): Array<{ toolUseId: string; output: unknown; isError: boolean }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ toolUseId: string; output: unknown; isError: boolean }> = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.type === "tool_result") {
      out.push({
        toolUseId: typeof entry.tool_use_id === "string" ? entry.tool_use_id : "",
        output: entry.content,
        isError: entry.is_error === true,
      });
    }
  }
  return out;
}

export function parseJsonlText(text: string, fallbackSessionId?: string): ParsedTranscript {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  const entries: JsonlEntry[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") entries.push(parsed as JsonlEntry);
    } catch {
      // skip malformed lines
    }
  }

  let sessionId = "";
  let cwd = "";
  let firstTs = "";
  let lastTs = "";

  const observations: RawObservation[] = [];
  const callNames = new Map<string, string>();
  const seenPrompts = new Set<string>();
  const seenResponses = new Set<string>();
  const fallbackTimestamp = new Date().toISOString();

  for (const entry of entries) {
    const payload = asRecord(entry.payload);
    const payloadType = asString(payload?.["type"]);

    if (entry.sessionId && !sessionId) sessionId = entry.sessionId;
    if (entry.session_id && !sessionId) sessionId = entry.session_id;
    if (!sessionId) {
      const payloadSessionId =
        asString(payload?.["sessionId"]) ??
        asString(payload?.["session_id"]) ??
        (entry.type === "session_meta" ? asString(payload?.["id"]) : undefined);
      if (payloadSessionId) sessionId = payloadSessionId;
    }
    if (entry.cwd && !cwd) cwd = entry.cwd;
    if (!cwd) {
      const payloadCwd = asString(payload?.["cwd"]);
      if (payloadCwd) cwd = payloadCwd;
    }
    const ts =
      asString(entry.timestamp) ??
      asString(payload?.["timestamp"]) ??
      fallbackTimestamp;
    if (!firstTs) firstTs = ts;
    lastTs = ts;

    const role = entry.message?.role;
    const content = entry.message?.content;

    if (entry.type === "user" && role === "user") {
      const toolResults = extractToolResults(content);
      if (toolResults.length > 0) {
        for (const result of toolResults) {
          observations.push({
            id: generateId("obs"),
            sessionId: sessionId || "imported",
            timestamp: ts,
            hookType: (result.isError ? "post_tool_failure" : "post_tool_use") as HookType,
            toolName: undefined,
            toolInput: { toolUseId: result.toolUseId },
            toolOutput: result.output,
            raw: entry,
          });
        }
      } else {
        const text = toText(content);
        if (text.trim().length > 0) {
          observations.push({
            id: generateId("obs"),
            sessionId: sessionId || "imported",
            timestamp: ts,
            hookType: "prompt_submit" as HookType,
            userPrompt: text,
            raw: entry,
          });
        }
      }
    } else if (entry.type === "assistant" && role === "assistant") {
      const text = toText(content);
      const tools = extractToolUses(content);
      if (text.trim().length > 0) {
        observations.push({
          id: generateId("obs"),
          sessionId: sessionId || "imported",
          timestamp: ts,
          hookType: "stop" as HookType,
          assistantResponse: text,
          raw: entry,
        });
      }
      for (const tool of tools) {
        observations.push({
          id: generateId("obs"),
          sessionId: sessionId || "imported",
          timestamp: ts,
          hookType: "pre_tool_use" as HookType,
          toolName: tool.name,
          toolInput: tool.input,
          raw: { toolUseId: tool.id, entry },
        });
      }
    } else if (entry.type === "event_msg" && payloadType === "user_message") {
      const prompt = asString(payload?.["message"]) ?? toText(payload?.["content"]);
      const normalized = prompt.trim();
      if (normalized.length > 0 && !seenPrompts.has(normalized)) {
        seenPrompts.add(normalized);
        observations.push({
          id: generateId("obs"),
          sessionId: sessionId || "imported",
          timestamp: ts,
          hookType: "prompt_submit" as HookType,
          userPrompt: prompt,
          raw: entry,
        });
      }
    } else if (entry.type === "event_msg" && payloadType === "agent_message") {
      const response = asString(payload?.["message"]) ?? toText(payload?.["content"]);
      const normalized = response.trim();
      if (normalized.length > 0 && !seenResponses.has(normalized)) {
        seenResponses.add(normalized);
        observations.push({
          id: generateId("obs"),
          sessionId: sessionId || "imported",
          timestamp: ts,
          hookType: "stop" as HookType,
          assistantResponse: response,
          raw: entry,
        });
      }
    } else if (entry.type === "response_item" && payloadType === "message") {
      const codexText = toText(payload?.["content"]);
      const normalized = codexText.trim();
      const codexRole = asString(payload?.["role"]);
      if (
        codexRole === "user" &&
        normalized.length > 0 &&
        !seenPrompts.has(normalized)
      ) {
        seenPrompts.add(normalized);
        observations.push({
          id: generateId("obs"),
          sessionId: sessionId || "imported",
          timestamp: ts,
          hookType: "prompt_submit" as HookType,
          userPrompt: codexText,
          raw: entry,
        });
      } else if (
        codexRole === "assistant" &&
        normalized.length > 0 &&
        !seenResponses.has(normalized)
      ) {
        seenResponses.add(normalized);
        observations.push({
          id: generateId("obs"),
          sessionId: sessionId || "imported",
          timestamp: ts,
          hookType: "stop" as HookType,
          assistantResponse: codexText,
          raw: entry,
        });
      }
    } else if (
      entry.type === "response_item" &&
      (payloadType === "function_call" || payloadType === "custom_tool_call")
    ) {
      const callId = asString(payload?.["call_id"]) ?? asString(payload?.["id"]) ?? "";
      const toolName = asString(payload?.["name"]) ?? "unknown";
      if (callId) callNames.set(callId, toolName);
      const input =
        payloadType === "function_call"
          ? parseJsonish(payload?.["arguments"])
          : parseJsonish(payload?.["input"]);
      observations.push({
        id: generateId("obs"),
        sessionId: sessionId || "imported",
        timestamp: ts,
        hookType: "pre_tool_use" as HookType,
        toolName,
        toolInput: input,
        raw: { callId, entry },
      });
    } else if (
      entry.type === "response_item" &&
      (payloadType === "function_call_output" ||
        payloadType === "custom_tool_call_output")
    ) {
      const callId = asString(payload?.["call_id"]) ?? asString(payload?.["id"]) ?? "";
      observations.push({
        id: generateId("obs"),
        sessionId: sessionId || "imported",
        timestamp: ts,
        hookType: (isFailureOutput(payload?.["output"])
          ? "post_tool_failure"
          : "post_tool_use") as HookType,
        toolName: callNames.get(callId),
        toolInput: { toolUseId: callId },
        toolOutput: outputValue(payload?.["output"]),
        raw: entry,
      });
    } else if (entry.type === "summary" || entry.type === "system") {
      // ignore meta entries
    }
  }

  const effectiveSessionId = sessionId || fallbackSessionId || generateId("sess");
  for (const obs of observations) {
    if (obs.sessionId === "imported") obs.sessionId = effectiveSessionId;
  }

  const nowIso = fallbackTimestamp;
  return {
    sessionId: effectiveSessionId,
    project: deriveProject(cwd),
    cwd: cwd || process.cwd(),
    startedAt: firstTs || nowIso,
    endedAt: lastTs || nowIso,
    observations,
  };
}
