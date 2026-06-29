import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadSession } from "../scripts/lib/session-loader.mjs";
import { buildTranscript } from "../scripts/lib/transcript.mjs";

// ── fixture: 3 main loops, one Agent spawn with a tool_result, one sub-agent ───

const TU1 = "toolu_sub1";
const TU_READ = "toolu_read";

function buildFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csa-transcript-"));
  const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  const main = [
    { type: "user", uuid: "u1", parentUuid: null, promptSource: "typed",
      message: { content: "Audit the contract" }, timestamp: "2026-06-01T00:00:00Z" },
    { type: "assistant", uuid: "a1", parentUuid: "u1", requestId: "r1",
      timestamp: "2026-06-01T00:00:01Z",
      message: { id: "m1", model: "claude-opus-4-8", stop_reason: "tool_use",
        content: [
          { type: "thinking", thinking: "Let me delegate this." },
          { type: "text", text: "Spawning a sub-agent." },
          { type: "tool_use", id: TU1, name: "Agent",
            input: { description: "Sub work", subagent_type: "general-purpose", prompt: "do it" } },
        ] } },
    { type: "user", uuid: "u2", parentUuid: "a1",
      message: { content: [{ type: "tool_result", tool_use_id: TU1, content: "done" }] },
      timestamp: "2026-06-01T00:00:30Z" },
    { type: "assistant", uuid: "a2", parentUuid: "u2", requestId: "r2",
      timestamp: "2026-06-01T00:00:31Z",
      message: { id: "m2", model: "claude-opus-4-8", stop_reason: "tool_use",
        content: [{ type: "tool_use", id: TU_READ, name: "Read", input: { file_path: "/x/y.sol" } }] } },
    { type: "user", uuid: "u3", parentUuid: "a2",
      message: { content: [{ type: "tool_result", tool_use_id: TU_READ, content: "FILE BODY", is_error: false }] },
      timestamp: "2026-06-01T00:00:40Z" },
    { type: "assistant", uuid: "a3", parentUuid: "u3", requestId: "r3",
      timestamp: "2026-06-01T00:00:41Z",
      message: { id: "m3", stop_reason: "end_turn", content: [{ type: "text", text: "All good" }] } },
  ];
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`),
    main.map((e) => JSON.stringify(e)).join("\n") + "\n");

  const subDir = path.join(dir, sessionId, "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, "agent-sub1.meta.json"),
    JSON.stringify({ agentType: "general-purpose", description: "Sub work", toolUseId: TU1, spawnDepth: 1 }));
  const sub = [
    { type: "user", uuid: "su1", parentUuid: null, message: { content: "do it" }, timestamp: "2026-06-01T00:00:02Z" },
    { type: "assistant", uuid: "sa1", parentUuid: "su1", requestId: "sr1", timestamp: "2026-06-01T00:00:03Z",
      message: { id: "sm1", stop_reason: "end_turn", content: [{ type: "text", text: "finished" }] } },
  ];
  fs.writeFileSync(path.join(subDir, "agent-sub1.jsonl"),
    sub.map((e) => JSON.stringify(e)).join("\n") + "\n");

  return path.join(dir, `${sessionId}.jsonl`);
}

const FIXTURE = buildFixture();

test("buildTranscript returns one step per main loop with thinking, text, and tools", () => {
  const t = buildTranscript(loadSession(FIXTURE), "main");
  assert.equal(t.agent, "main");
  assert.equal(t.steps.length, 3);

  const [s1] = t.steps;
  assert.equal(s1.turn, 1);
  assert.equal(s1.model, "claude-opus-4-8");
  assert.deepEqual(s1.thinking, ["Let me delegate this."]);
  assert.equal(s1.text, "Spawning a sub-agent.");
  assert.equal(s1.toolCalls.length, 1);
  assert.equal(s1.toolCalls[0].name, "Agent");
});

test("buildTranscript pairs each tool call with the result that came back", () => {
  const t = buildTranscript(loadSession(FIXTURE), "main");

  // Agent spawn (loop 1) carries its tool_result and a deep-link handle.
  const agentCall = t.steps[0].toolCalls[0];
  assert.equal(agentCall.result.text, "done");
  assert.equal(agentCall.result.isError, false);
  assert.equal(agentCall.spawnHandle, "s1");

  // Read (loop 2) result is paired from the following user event.
  const readCall = t.steps[1].toolCalls[0];
  assert.equal(readCall.name, "Read");
  assert.equal(readCall.result.text, "FILE BODY");
  assert.equal(readCall.spawnHandle, null);
});

test("buildTranscript keeps the typed prompt as an input but drops tool-result echoes", () => {
  const t = buildTranscript(loadSession(FIXTURE), "main");
  // Loop 1: the typed user message is a real input.
  assert.ok(t.steps[0].inputs.some((i) => i.role === "user" && /Audit the contract/.test(i.content)));
  // Loop 2: its only delta is the Agent tool_result echo, which is filtered out.
  assert.equal(t.steps[1].inputs.length, 0);
});

test("buildTranscript works for a sub-agent and returns null for unknown agents", () => {
  const s = loadSession(FIXTURE);
  const sub = buildTranscript(s, "s1");
  assert.equal(sub.steps.length, 1);
  assert.equal(sub.steps[0].text, "finished");
  assert.equal(buildTranscript(s, "nope"), null);
});
