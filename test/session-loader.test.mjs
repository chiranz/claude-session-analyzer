import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadSession, getContext, extractPrompts, resolveAgent, getAgentIndex } from "../scripts/lib/session-loader.mjs";
import { buildLoopReport, segmentMainLoops } from "../scripts/lib/loop-report.mjs";

// ── synthetic but realistic session fixture ───────────────────────────────────
//
// 3 main loops across a typed segment and a queued segment, with one Agent spawn
// linked to a sub-agent that ran 2 loops.

const TU1 = "toolu_sub1";

function buildFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asa-loader-"));
  const sessionId = "11111111-2222-3333-4444-555555555555";

  const main = [
    { type: "user", uuid: "u1", parentUuid: null, promptSource: "typed", gitBranch: "main",
      message: { content: "Audit the contract" }, timestamp: "2026-06-01T00:00:00Z" },
    { type: "assistant", uuid: "a1", parentUuid: "u1", requestId: "r1",
      timestamp: "2026-06-01T00:00:01Z",
      message: { id: "m1", model: "claude-opus-4-8", stop_reason: "tool_use",
        content: [{ type: "tool_use", id: TU1, name: "Agent",
          input: { description: "Sub work", subagent_type: "general-purpose", prompt: "do it" } }] } },
    { type: "user", uuid: "u2", parentUuid: "a1",
      message: { content: [{ type: "tool_result", tool_use_id: TU1, content: "done" }] },
      timestamp: "2026-06-01T00:00:30Z" },
    { type: "assistant", uuid: "a2", parentUuid: "u2", requestId: "r2",
      timestamp: "2026-06-01T00:00:31Z",
      message: { id: "m2", stop_reason: "end_turn", content: [{ type: "text", text: "All good" }] } },
    { type: "queue-operation", operation: "enqueue", content: "Please also add tests",
      timestamp: "2026-06-01T00:00:40Z" },
    { type: "assistant", uuid: "a3", parentUuid: "a2", requestId: "r3",
      timestamp: "2026-06-01T00:00:41Z",
      message: { id: "m3", stop_reason: "end_turn", content: [{ type: "text", text: "Added tests" }] } },
  ];
  fs.writeFileSync(
    path.join(dir, `${sessionId}.jsonl`),
    main.map((e) => JSON.stringify(e)).join("\n") + "\n"
  );

  const subDir = path.join(dir, sessionId, "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(
    path.join(subDir, "agent-sub1.meta.json"),
    JSON.stringify({ agentType: "general-purpose", description: "Sub work", toolUseId: TU1, spawnDepth: 1 })
  );
  const sub = [
    { type: "user", uuid: "su1", parentUuid: null, message: { content: "do it" }, timestamp: "2026-06-01T00:00:02Z" },
    { type: "assistant", uuid: "sa1", parentUuid: "su1", requestId: "sr1", timestamp: "2026-06-01T00:00:03Z",
      message: { id: "sm1", stop_reason: "tool_use", content: [{ type: "text", text: "working" }] } },
    { type: "assistant", uuid: "sa2", parentUuid: "sa1", requestId: "sr2", timestamp: "2026-06-01T00:00:10Z",
      message: { id: "sm2", stop_reason: "end_turn", content: [{ type: "text", text: "finished" }] } },
  ];
  fs.writeFileSync(
    path.join(subDir, "agent-sub1.jsonl"),
    sub.map((e) => JSON.stringify(e)).join("\n") + "\n"
  );

  return path.join(dir, `${sessionId}.jsonl`);
}

const FIXTURE = buildFixture();

// ── loadSession ───────────────────────────────────────────────────────────────

test("loadSession indexes main turns, sub-agents, and spawns", () => {
  const s = loadSession(FIXTURE);
  assert.equal(s.main.turns.length, 3);
  assert.equal(s.subagents.length, 1);
  assert.equal(s.subagents[0].agentId, "sub1");
  assert.equal(s.subagents[0].index.turns.length, 2);
  assert.equal(s.spawns.length, 1);
  assert.equal(s.spawns[0].toolUseId, TU1);
  assert.equal(s.spawns[0].linkedAgent.agentId, "sub1"); // toolUseId links spawn → child
  assert.equal(s.userPrompts.length, 1);
  assert.equal(s.queued.length, 1);
});

// ── sub-agent handles + hand-off ──────────────────────────────────────────────

test("sub-agents get a stable handle, captured task, and returned answer", () => {
  const s = loadSession(FIXTURE);
  const sub = s.subagents[0];
  assert.equal(sub.handle, "s1"); // first (only) spawn
  assert.equal(sub.spawnedAtMainTurn, 1);
  assert.match(sub.task, /do it/); // the prompt passed to the Agent tool
  assert.match(sub.answer, /finished/); // its final assistant message
});

test("resolveAgent accepts handle, full id, and prefix", () => {
  const s = loadSession(FIXTURE);
  assert.equal(resolveAgent(s, "main"), "main");
  assert.equal(resolveAgent(s, "s1"), "sub1");
  assert.equal(resolveAgent(s, "sub1"), "sub1");
  assert.equal(resolveAgent(s, "sub"), "sub1"); // prefix
  assert.equal(resolveAgent(s, "nope"), null);
});

test("getAgentIndex resolves a handle to the sub-agent timeline", () => {
  const s = loadSession(FIXTURE);
  const byHandle = getAgentIndex(s, "s1");
  const byId = getAgentIndex(s, "sub1");
  assert.equal(byHandle.turns.length, 2);
  assert.equal(byHandle, byId); // same index object
});

// ── buildLoopReport / segmentMainLoops ────────────────────────────────────────

test("buildLoopReport counts main, sub, combined and links spawn turn", () => {
  const r = buildLoopReport(loadSession(FIXTURE));
  assert.equal(r.totals.main, 3);
  assert.equal(r.totals.subagents, 2);
  assert.equal(r.totals.combined, 5);
  assert.equal(r.spawns, 1);
  assert.equal(r.subagents[0].agentId, "sub1");
  assert.equal(r.subagents[0].loops, 2);
  assert.equal(r.subagents[0].spawnedAtMainTurn, 1);
});

test("segmentMainLoops splits at the queued boundary", () => {
  const segs = segmentMainLoops(loadSession(FIXTURE));
  assert.equal(segs.length, 2);
  assert.equal(segs[0].kind, "typed");
  assert.equal(segs[0].loops, 2);
  assert.deepEqual(segs[0].turnRange, [1, 2]);
  assert.equal(segs[1].kind, "queued");
  assert.equal(segs[1].loops, 1);
  assert.deepEqual(segs[1].turnRange, [3, 3]);
});

// ── getContext ────────────────────────────────────────────────────────────────

test("getContext delta returns the new user block for turn 1", () => {
  const ctx = getContext(loadSession(FIXTURE), 1, "main", "delta");
  assert.equal(ctx.mode, "delta");
  assert.equal(ctx.turn, 1);
  const userBlock = ctx.deltaPrompt.find((b) => b.role === "user");
  assert.ok(userBlock);
  assert.match(userBlock.content, /Audit the contract/);
});

test("getContext full builds a cumulative prompt with stats", () => {
  const ctx = getContext(loadSession(FIXTURE), 2, "main", "full");
  assert.equal(ctx.mode, "full");
  assert.ok(ctx.fullPrompt);
  assert.ok(ctx.fullPrompt.stats.messageCount >= 1);
});

test("getContext errors on out-of-range turn and unknown agent", () => {
  const s = loadSession(FIXTURE);
  const oor = getContext(s, 99, "main", "delta");
  assert.match(oor.error, /never reached/);
  assert.equal(oor.maxTurn, 3);

  const bad = getContext(s, 1, "no-such-agent", "delta");
  assert.match(bad.error, /Unknown agent/);
});

test("readJsonl/loadSession throws a located error on a missing file", () => {
  assert.throws(() => loadSession("/nope/missing.jsonl"), /Session not found/);
});

// ── loops --json report shape (spec §6.4) ─────────────────────────────────────

test("buildLoopReport has the documented JSON shape", () => {
  const r = buildLoopReport(loadSession(FIXTURE));
  assert.deepEqual(Object.keys(r).sort(), ["main", "sessionId", "spawns", "subagents", "totals"].sort());
  assert.deepEqual(Object.keys(r.totals).sort(), ["combined", "main", "subagents"].sort());
  assert.ok(Array.isArray(r.main.segments));
  for (const seg of r.main.segments) {
    assert.ok(["typed", "queued", "start"].includes(seg.kind));
    assert.equal(typeof seg.loops, "number");
  }
});

// ── extractPrompts (spec §6.7) ────────────────────────────────────────────────

test("extractPrompts returns full typed + queued segments in order", () => {
  const prompts = extractPrompts(FIXTURE);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].kind, "typed");
  assert.equal(prompts[0].segment, 1);
  assert.equal(prompts[0].content, "Audit the contract"); // untruncated
  assert.equal(prompts[1].kind, "queued");
  assert.equal(prompts[1].content, "Please also add tests");
});
