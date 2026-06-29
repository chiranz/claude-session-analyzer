import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "bin", "csa.mjs");
const SESSION_ID = "12121212-3434-5656-7878-909090909090";

/** A temp Claude project folder with one two-turn session. Used as CSA_PROJECT_DIR. */
function makeProjectDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csa-cli-"));
  const events = [
    { type: "user", uuid: "u1", parentUuid: null, promptSource: "typed", gitBranch: "main",
      cwd: "/repo", message: { content: "Do the thing" }, timestamp: "2026-06-01T00:00:00Z" },
    { type: "assistant", uuid: "a1", parentUuid: "u1", requestId: "r1", timestamp: "2026-06-01T00:00:01Z",
      message: { id: "m1", model: "claude-opus-4-8", stop_reason: "end_turn",
        content: [{ type: "text", text: "Done thing" }] } },
    { type: "user", uuid: "u2", parentUuid: "a1", promptSource: "typed",
      message: { content: "Do another" }, timestamp: "2026-06-01T00:01:00Z" },
    { type: "assistant", uuid: "a2", parentUuid: "u2", requestId: "r2", timestamp: "2026-06-01T00:01:01Z",
      message: { id: "m2", model: "claude-opus-4-8", stop_reason: "end_turn",
        content: [{ type: "text", text: "Done another" }] } },
  ];
  fs.writeFileSync(path.join(dir, `${SESSION_ID}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return dir;
}

/** A temp project with one session that spawns one sub-agent, with token usage. */
function makeSpawnDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csa-spawn-"));
  const sid = "22222222-cccc-cccc-cccc-cccccccccccc";
  const TU = "toolu_kid";
  const main = [
    { type: "user", uuid: "u1", parentUuid: null, promptSource: "typed", cwd: "/repo",
      message: { content: "delegate please" }, timestamp: "2026-06-01T00:00:00Z" },
    { type: "assistant", uuid: "a1", parentUuid: "u1", requestId: "r1", timestamp: "2026-06-01T00:00:01Z",
      message: { id: "m1", model: "claude-opus-4-8", stop_reason: "tool_use",
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200 },
        content: [{ type: "tool_use", id: TU, name: "Agent",
          input: { description: "Do subtask", subagent_type: "general-purpose", prompt: "please do the subtask" } }] } },
    { type: "user", uuid: "u2", parentUuid: "a1",
      message: { content: [{ type: "tool_result", tool_use_id: TU, content: "subtask complete" }] },
      timestamp: "2026-06-01T00:02:00Z" },
    { type: "assistant", uuid: "a2", parentUuid: "u2", requestId: "r2", timestamp: "2026-06-01T00:02:01Z",
      message: { id: "m2", model: "claude-opus-4-8", stop_reason: "end_turn",
        usage: { input_tokens: 50, output_tokens: 30, cache_read_input_tokens: 8000, cache_creation_input_tokens: 0 },
        content: [{ type: "text", text: "all set" }] } },
  ];
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), main.map((e) => JSON.stringify(e)).join("\n") + "\n");

  const subDir = path.join(dir, sid, "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, "agent-kid01.meta.json"),
    JSON.stringify({ agentType: "general-purpose", description: "Do subtask", toolUseId: TU, spawnDepth: 1 }));
  const sub = [
    { type: "user", uuid: "su1", parentUuid: null, message: { content: "please do the subtask" }, timestamp: "2026-06-01T00:00:05Z" },
    { type: "assistant", uuid: "sa1", parentUuid: "su1", requestId: "sr1", timestamp: "2026-06-01T00:00:06Z",
      message: { id: "sm1", stop_reason: "end_turn", content: [{ type: "text", text: "subtask complete" }] } },
  ];
  fs.writeFileSync(path.join(subDir, "agent-kid01.jsonl"), sub.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return dir;
}

/** Run csa; return { status, stdout, stderr } without throwing on non-zero exit. */
function run(args, projectDir, extraEnv = {}) {
  try {
    const stdout = execFileSync("node", [BIN, ...args], {
      env: { ...process.env, CSA_PROJECT_DIR: projectDir, CSA_NO_PAGER: "1", CSA_SESSION: "", CSA_AGENT: "", ...extraEnv },
      encoding: "utf8",
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

/** A temp project with two distinguishable sessions (older + newer). */
function makeTwoSessionDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csa-cli2-"));
  const mk = (id, content, ts) =>
    fs.writeFileSync(
      path.join(dir, `${id}.jsonl`),
      JSON.stringify({ type: "user", promptSource: "typed", cwd: "/repo", message: { content }, timestamp: ts }) +
        "\n" +
        JSON.stringify({ type: "assistant", uuid: "a", parentUuid: null, requestId: "r", timestamp: ts,
          message: { id: "m", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } }) +
        "\n"
    );
  mk("00000000-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "older session prompt", "2026-06-01T00:00:00Z");
  mk("11111111-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "newer session prompt", "2026-06-02T00:00:00Z");
  return dir;
}

// ── export-prompt: stdout by default, file only with --out (spec §6.9) ─────────

test("export-prompt prints to stdout by default and writes no file", () => {
  const dir = makeProjectDir();
  const before = fs.readdirSync(dir);
  const r = run(["--session", "1", "export-prompt", "1"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Full LLM Prompt — Turn 1/);
  assert.deepEqual(fs.readdirSync(dir), before); // no new files
});

test("export-prompt --out writes the file and reports it", () => {
  const dir = makeProjectDir();
  const out = path.join(dir, "out.md");
  const r = run(["--session", "1", "export-prompt", "1", "--out", out], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^Wrote /);
  assert.ok(fs.existsSync(out));
  assert.match(fs.readFileSync(out, "utf8"), /Full LLM Prompt — Turn 1/);
});

test("export-prompt --json --out writes valid JSON", () => {
  const dir = makeProjectDir();
  const out = path.join(dir, "out.json");
  run(["--session", "1", "export-prompt", "1", "--json", "--out", out], dir);
  const parsed = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(parsed.turn, 1);
});

// ── context: delta default, full mode, error paths (spec §6.8, §8.3) ──────────

test("context defaults to delta mode", () => {
  const dir = makeProjectDir();
  const r = run(["--session", "1", "context", "1"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Delta \(\d+ new blocks/);
  assert.match(r.stdout, /Do the thing/);
});

test("context --mode full renders the cumulative prompt", () => {
  const dir = makeProjectDir();
  const r = run(["--session", "1", "context", "2", "--mode", "full"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Messages \(full cumulative conversation\)/);
});

test("context (delta) also shows the model's response for that turn", () => {
  const dir = makeProjectDir();
  const r = run(["--session", "1", "context", "1"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Assistant response \(turn 1\)/);
  assert.match(r.stdout, /Done thing/); // the assistant's text for turn 1
});

test("context out-of-range turn exits 1 with a turns hint", () => {
  const dir = makeProjectDir();
  const r = run(["--session", "1", "context", "99"], dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Turn 99 not found/);
  assert.match(r.stderr, /Max turn: 2/);
});

test("unknown agent exits 1 with a spawns hint", () => {
  const dir = makeProjectDir();
  const r = run(["--session", "1", "--agent", "nope", "context", "1"], dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unknown agent/);
});

test("commands default to the latest session (no -s needed)", () => {
  const dir = makeProjectDir();
  const r = run(["loops"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Main agent loops/);
});

test("-s selects a session by its list number", () => {
  const dir = makeProjectDir();
  const r = run(["loops", "-s", "1"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Main agent loops/);
});

test("context 5 -s 1 keeps turn positional while -s picks the session", () => {
  const dir = makeProjectDir();
  const r = run(["context", "2", "-s", "1"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Turn: 2/);
});

test("bare `csa` lists sessions", () => {
  const dir = makeProjectDir();
  const r = run([], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Do the thing/);
});

test("`csa ls` is an alias for sessions", () => {
  const dir = makeProjectDir();
  const r = run(["ls"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Do the thing/);
});

test("listing an empty project is not an error (exit 0)", () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "csa-cli-empty-"));
  const r = run(["ls"], empty);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /No sessions in this project yet/);
});

// ── a couple of smoke checks for the wired commands ───────────────────────────

test("loops --json emits the documented totals shape", () => {
  const dir = makeProjectDir();
  const r = run(["--session", "1", "loops", "--json"], dir);
  const report = JSON.parse(r.stdout);
  assert.equal(report.totals.main, 2);
  assert.equal(report.totals.combined, 2);
});

test("sessions lists the prompt but hides the raw UUID", () => {
  const dir = makeProjectDir();
  const r = run(["sessions"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Do the thing/);
  assert.doesNotMatch(r.stdout, /12121212/); // UUID hidden from the list now
});

test("summary still shows the full UUID and the stable number", () => {
  const dir = makeProjectDir();
  const r = run(["summary"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /12121212-3434-5656-7878-909090909090/);
  assert.match(r.stdout, /#1/); // stable number surfaced
});

// ── CSA_SESSION / CSA_AGENT pinning (replaces the REPL's active-session state) ─

test("CSA_SESSION pins a session for the shell", () => {
  const dir = makeTwoSessionDir();
  // Stable numbers: #1 = oldest. Pin #1 and summary should show the older one.
  const r = run(["summary"], dir, { CSA_SESSION: "1" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /older session prompt/);
});

test("-s overrides CSA_SESSION", () => {
  const dir = makeTwoSessionDir();
  // env pins #1 (older); -s 2 (newer) must win.
  const r = run(["summary", "-s", "2"], dir, { CSA_SESSION: "1" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /newer session prompt/);
});

test("no pin and no -s still defaults to latest", () => {
  const dir = makeTwoSessionDir();
  const r = run(["summary"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /newer session prompt/);
});

test("CSA_AGENT focuses an agent for turns (unknown id surfaces as an error)", () => {
  const dir = makeProjectDir();
  // No sub-agents in this fixture, so pinning a bogus agent should error like --agent would.
  const r = run(["turns"], dir, { CSA_AGENT: "ghost" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unknown agent/);
});

// ── sub-agents: tree, -a drill-in, spawns hand-off, token lens ────────────────

test("tree renders main + spawned sub-agents with returned size", () => {
  const dir = makeSpawnDir();
  const r = run(["tree"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /main \(2 loops\)/);
  assert.match(r.stdout, /turn 1: spawned 1 agent/);
  assert.match(r.stdout, /s1 {2}Do subtask/);
  assert.match(r.stdout, /returned/);
});

test("-a s1 drills into the sub-agent timeline", () => {
  const dir = makeSpawnDir();
  const r = run(["loops", "-a", "s1"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Agent: s1/);
  assert.match(r.stdout, /LLM loops: 1/);
});

test("context -a s1 shows the sub-agent's first loop", () => {
  const dir = makeSpawnDir();
  const r = run(["context", "1", "-a", "s1"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Agent: s1/);
  assert.match(r.stdout, /please do the subtask/); // the task it received
});

test("spawns shows the task given and answer returned", () => {
  const dir = makeSpawnDir();
  const r = run(["spawns"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Task: +please do the subtask/);
  assert.match(r.stdout, /Answer: +subtask complete/);
});

test("turns --tokens shows the per-loop context size", () => {
  const dir = makeSpawnDir();
  const r = run(["turns", "--tokens"], dir);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Ctx in/);
  // turn 1: 100 + 5000 + 200 = 5300 ≈ "5.3k"
  assert.match(r.stdout, /5\.3k/);
});
