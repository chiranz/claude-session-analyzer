import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  indexSessions,
  summarizeSession,
  parseSince,
  truncate,
} from "../scripts/lib/session-index.mjs";

// ── fixture builder ───────────────────────────────────────────────────────────

function makeProject(sessions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csa-idx-"));
  for (const [id, spec] of Object.entries(sessions)) {
    const lines = (spec.events ?? []).map((e) => JSON.stringify(e)).join("\n");
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines + "\n");
    for (const meta of spec.subagents ?? []) {
      const subDir = path.join(dir, id, "subagents");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, `agent-${meta}.meta.json`), "{}");
    }
  }
  return dir;
}

function typed(content, ts, extra = {}) {
  return {
    type: "user",
    promptSource: "typed",
    message: { content },
    timestamp: ts,
    ...extra,
  };
}

function assistant(requestId, ts) {
  return { type: "assistant", requestId, message: { id: "m" }, timestamp: ts };
}

// ── summarizeSession fields ───────────────────────────────────────────────────

test("summarizeSession extracts firstPrompt, mainLoops, subAgents, lastActive, gitBranch", () => {
  const dir = makeProject({
    s1: {
      events: [
        typed("First real message", "2026-06-01T00:00:00Z", { gitBranch: "main" }),
        assistant("req-1", "2026-06-01T00:00:01Z"),
        assistant("req-1", "2026-06-01T00:00:02Z"), // same request → one loop
        assistant("req-2", "2026-06-01T00:00:03Z"),
        typed("Second message", "2026-06-01T00:00:04Z"),
      ],
      subagents: ["aaa", "bbb"],
    },
  });
  const s = summarizeSession(dir, "s1.jsonl");
  assert.equal(s.firstPrompt, "First real message");
  assert.equal(s.mainLoops, 2); // distinct requestIds
  assert.equal(s.subAgents, 2);
  assert.equal(s.gitBranch, "main");
  assert.equal(s.lastActive, "2026-06-01T00:00:04Z");
});

test("summarizeSession ignores meta and non-typed user events for firstPrompt", () => {
  const dir = makeProject({
    s1: {
      events: [
        { type: "user", isMeta: true, promptSource: "typed", message: { content: "meta noise" }, timestamp: "2026-06-01T00:00:00Z" },
        { type: "user", promptSource: "tool_result", message: { content: "tool output" }, timestamp: "2026-06-01T00:00:01Z" },
        typed("the actual first prompt", "2026-06-01T00:00:02Z"),
      ],
    },
  });
  const s = summarizeSession(dir, "s1.jsonl");
  assert.equal(s.firstPrompt, "the actual first prompt");
});

test("summarizeSession tolerates a corrupt line during listing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csa-idx-"));
  fs.writeFileSync(
    path.join(dir, "s1.jsonl"),
    JSON.stringify(typed("ok", "2026-06-01T00:00:00Z")) + "\n{not json}\n"
  );
  const s = summarizeSession(dir, "s1.jsonl");
  assert.equal(s.firstPrompt, "ok");
});

// ── indexSessions ordering + filters ──────────────────────────────────────────

test("indexSessions sorts most-recently-active first", () => {
  const dir = makeProject({
    older: { events: [typed("old", "2026-06-01T00:00:00Z")] },
    newer: { events: [typed("new", "2026-06-02T00:00:00Z")] },
  });
  const list = indexSessions(dir);
  assert.deepEqual(list.map((s) => s.sessionId), ["newer", "older"]);
});

test("indexSessions --search filters by first-prompt text (case-insensitive)", () => {
  const dir = makeProject({
    a: { events: [typed("Audit the contract", "2026-06-02T00:00:00Z")] },
    b: { events: [typed("Write some docs", "2026-06-01T00:00:00Z")] },
  });
  const list = indexSessions(dir, { search: "audit" });
  assert.deepEqual(list.map((s) => s.sessionId), ["a"]);
});

test("indexSessions --limit caps rows", () => {
  const dir = makeProject({
    a: { events: [typed("a", "2026-06-03T00:00:00Z")] },
    b: { events: [typed("b", "2026-06-02T00:00:00Z")] },
    c: { events: [typed("c", "2026-06-01T00:00:00Z")] },
  });
  assert.equal(indexSessions(dir, { limit: 2 }).length, 2);
});

test("indexSessions --since keeps only sessions within window", () => {
  const now = new Date("2026-06-10T00:00:00Z");
  const dir = makeProject({
    recent: { events: [typed("recent", "2026-06-09T00:00:00Z")] },
    stale: { events: [typed("stale", "2026-05-01T00:00:00Z")] },
  });
  // parseSince is time-relative; assert its math directly, then the filter result.
  assert.equal(parseSince("7d", now).toISOString(), "2026-06-03T00:00:00.000Z");
  const list = indexSessions(dir, { since: "2026-06-05T00:00:00Z" });
  assert.deepEqual(list.map((s) => s.sessionId), ["recent"]);
});

test("indexSessions returns [] for a directory with no jsonl", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csa-idx-"));
  assert.deepEqual(indexSessions(dir), []);
});

// ── parseSince / truncate ─────────────────────────────────────────────────────

test("parseSince handles days, hours, ISO, and rejects garbage", () => {
  const now = new Date("2026-06-10T12:00:00Z");
  assert.equal(parseSince("24h", now).toISOString(), "2026-06-09T12:00:00.000Z");
  assert.equal(parseSince("2026-01-01", now).getUTCFullYear(), 2026);
  assert.equal(parseSince("nonsense", now), null);
  assert.equal(parseSince("", now), null);
});

test("truncate collapses whitespace and adds ellipsis past the limit", () => {
  assert.equal(truncate("a\n  b   c"), "a b c");
  assert.equal(truncate("abcdef", 3), "abc…");
  assert.equal(truncate("", 5), "");
});
