/**
 * Builds a per-step transcript for one agent (main or a sub-agent), pairing
 * each tool CALL with the tool RESULT that came back for it. This is the shape
 * the web UI renders: for every LLM loop you see what arrived (the delta), what
 * the model thought, what it said, the tools it called, and what each returned.
 *
 * Pure: takes a loaded session (from session-loader's loadSession) + an agent
 * label, returns plain data. No I/O, no printing.
 */

import { getAgentIndex } from "./session-loader.mjs";

const RESULT_CAP = 20000; // keep API payloads sane; UI shows "+N more" hint

/** Tool result `content` is a string or an array of {type:"text",text}. Flatten. */
function flattenResultContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b === "string" ? b : b.text ?? JSON.stringify(b))).join("\n");
  }
  if (content == null) return "";
  return JSON.stringify(content, null, 2);
}

function capText(s) {
  if (typeof s !== "string") return { text: "", truncated: false, fullLength: 0 };
  if (s.length <= RESULT_CAP) return { text: s, truncated: false, fullLength: s.length };
  return { text: s.slice(0, RESULT_CAP), truncated: true, fullLength: s.length };
}

/** All tool_use_id → {content, isError} for an agent, scanned once from its events. */
function collectToolResults(byUuid) {
  const map = new Map();
  for (const e of byUuid.values()) {
    if (e.type !== "user") continue;
    const c = e.message?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b.type === "tool_result") {
        const flat = flattenResultContent(b.content);
        const capped = capText(flat);
        map.set(b.tool_use_id, {
          ...capped,
          isError: !!b.is_error,
          timestamp: e.timestamp ?? null,
        });
      }
    }
  }
  return map;
}

/** A delta input that is actually a tool result (extractUserContent stringifies these). */
function isToolResultEcho(d) {
  return d.role === "user" && typeof d.content === "string" && /^\[tool_result\b/.test(d.content.trim());
}

/**
 * @returns {{ agent, label, steps: Array }|null} null if the agent is unknown.
 * Each step is one LLM loop:
 *   { turn, requestId, timestamp, model, stopReason, usage,
 *     inputs:   [{ role, kind, isMeta, content }],          // new context this loop
 *     thinking: [string],                                    // thinking blocks
 *     text:     string,                                      // assistant prose
 *     toolCalls:[{ id, name, input, result, spawnHandle }] } // calls + paired results
 */
export function buildTranscript(session, agentLabel = "main") {
  const index = getAgentIndex(session, agentLabel);
  if (!index) return null;

  const results = collectToolResults(index.byUuid);

  // toolUseId → sub-agent handle, so Agent/Task calls can deep-link to a child.
  const spawnHandleByToolUse = new Map();
  for (const sp of session.spawns) {
    const sub = sp.linkedAgent?.agentId
      ? session.subagents.find((x) => x.agentId === sp.linkedAgent.agentId)
      : null;
    if (sub?.handle) spawnHandleByToolUse.set(sp.toolUseId, sub.handle);
  }

  const allEvents = [...index.byUuid.values()];

  const steps = index.turns.map((t) => {
    // Reassemble this loop's assistant blocks (thinking / text / tool_use) in order.
    const blocks = allEvents
      .filter((e) => e.type === "assistant" && e.requestId === t.requestId)
      .sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""))
      .flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content : []));

    const thinking = blocks.filter((b) => b.type === "thinking" && b.thinking).map((b) => b.thinking);
    const text = blocks
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join("\n\n");

    const toolCalls = blocks
      .filter((b) => b.type === "tool_use")
      .map((b) => ({
        id: b.id,
        name: b.name,
        input: b.input ?? {},
        result: results.get(b.id) ?? null,
        spawnHandle: spawnHandleByToolUse.get(b.id) ?? null,
      }));

    // Delta inputs minus tool-result echoes (those are shown on their tool call).
    const inputs = (t.deltaPrompt ?? [])
      .filter((d) => !isToolResultEcho(d))
      .map((d) => ({
        role: d.role,
        kind: d.kind ?? null,
        isMeta: !!d.isMeta,
        content: typeof d.content === "string" ? d.content : JSON.stringify(d.content),
      }));

    return {
      turn: t.turn,
      requestId: t.requestId,
      timestamp: t.timestamp,
      model: t.model ?? null,
      stopReason: t.stopReason ?? null,
      usage: t.usage ?? null,
      inputs,
      thinking,
      text,
      toolCalls,
    };
  });

  const label =
    agentLabel === "main"
      ? "main"
      : session.subagents.find((s) => s.agentId === index.label || s.handle === agentLabel)?.handle ??
        agentLabel;

  return { agent: agentLabel, label, steps };
}
