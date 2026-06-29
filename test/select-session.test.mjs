import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { selectSession } from "../scripts/lib/session-index.mjs";

/** Project dir with sessions whose ids and last-active times we control. */
function makeProject(sessions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csa-sel-"));
  for (const [id, ts] of Object.entries(sessions)) {
    const e = { type: "user", promptSource: "typed", message: { content: "hi" }, timestamp: ts };
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify(e) + "\n");
  }
  return dir;
}

// Two sessions; "bbbb..." is newer so it sorts first in the index.
const A = "aaaaaaaa-0000-0000-0000-000000000000";
const B = "bbbbbbbb-1111-1111-1111-111111111111";
function project() {
  return makeProject({ [A]: "2026-06-01T00:00:00Z", [B]: "2026-06-02T00:00:00Z" });
}

test("selects by 1-based list index (newest first)", () => {
  const sel = selectSession(project(), { selector: "1" });
  assert.equal(sel.ok, true);
  assert.equal(sel.session.sessionId, B); // index 1 = newest
});

test("selects by partial-UUID prefix", () => {
  const sel = selectSession(project(), { selector: "aaaaaaaa" });
  assert.equal(sel.ok, true);
  assert.equal(sel.session.sessionId, A);
});

test("short unique prefix is enough", () => {
  const sel = selectSession(project(), { selector: "bb" });
  assert.equal(sel.ok, true);
  assert.equal(sel.session.sessionId, B);
});

test("--latest picks the most recently active", () => {
  const sel = selectSession(project(), { latest: true });
  assert.equal(sel.ok, true);
  assert.equal(sel.session.sessionId, B);
});

test("no selector and no --latest → NO_SELECTION", () => {
  const sel = selectSession(project(), {});
  assert.equal(sel.ok, false);
  assert.equal(sel.code, "NO_SELECTION");
});

test("unknown prefix → NOT_FOUND with available list", () => {
  const sel = selectSession(project(), { selector: "zzzz" });
  assert.equal(sel.ok, false);
  assert.equal(sel.code, "NOT_FOUND");
  assert.ok(sel.available.includes("aaaaaaaa"));
});

test("index out of range → INDEX_OUT_OF_RANGE", () => {
  const sel = selectSession(project(), { selector: "9" });
  assert.equal(sel.ok, false);
  assert.equal(sel.code, "INDEX_OUT_OF_RANGE");
  assert.equal(sel.max, 2);
});

test("ambiguous prefix → AMBIGUOUS_SESSION", () => {
  const dir = makeProject({
    "abc11111-0000-0000-0000-000000000000": "2026-06-01T00:00:00Z",
    "abc22222-1111-1111-1111-111111111111": "2026-06-02T00:00:00Z",
  });
  const sel = selectSession(dir, { selector: "abc" });
  assert.equal(sel.ok, false);
  assert.equal(sel.code, "AMBIGUOUS_SESSION");
  assert.equal(sel.matches.length, 2);
});

test("empty project → NO_SESSIONS", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csa-sel-"));
  const sel = selectSession(dir, { latest: true });
  assert.equal(sel.ok, false);
  assert.equal(sel.code, "NO_SESSIONS");
});
