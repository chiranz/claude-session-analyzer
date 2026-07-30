import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import {
  codexHome,
  sessionsRoot,
  listRolloutFiles,
  readSessionMeta,
  resolveProject,
  indexSessions,
  selectSession,
  loadSession,
  translateRollout,
  extractPrompts,
} from "../scripts/lib/providers/codex.mjs";
import { getProvider, resolveProviderName, PROVIDER_IDS } from "../scripts/lib/providers/index.mjs";

// ── fixture harness ───────────────────────────────────────────────────────────
//
// Builds a hermetic CODEX_HOME with the real on-disk layout Codex uses:
//   sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl   (+ archived_sessions/)
// Record shapes below mirror rollouts written by codex-cli 0.145.0.

const REPO = "/Users/you/repo";

const rec = (type, payload, timestamp) => ({ timestamp, type, payload });

const tokenCount = (ts, { input, cached = 0, output, reasoning = 0 }) =>
  rec(
    "event_msg",
    {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          cache_write_input_tokens: 0,
          output_tokens: output,
          reasoning_output_tokens: reasoning,
          total_tokens: input + output,
        },
        model_context_window: 258400,
      },
    },
    ts
  );

/**
 * A faithful small rollout: system instructions, a developer message, a typed
 * prompt (logged twice, as Codex does), then three model calls — an
 * exec_command, an apply_patch custom tool, and a final answer.
 */
function rolloutRecords({ sessionId, cwd = REPO, day = "01" } = {}) {
  const t = (s) => `2026-06-${day}T00:00:${String(s).padStart(2, "0")}.000Z`;
  return [
    rec(
      "session_meta",
      {
        session_id: sessionId,
        cwd,
        originator: "codex_cli_rs",
        cli_version: "0.145.0",
        model_provider: "openai",
        base_instructions: { text: "You are Codex, an agent based on GPT-5." },
        git: { branch: "main", commit_hash: "abc123" },
      },
      t(0)
    ),
    rec("event_msg", { type: "task_started", turn_id: "turn-1", model_context_window: 258400 }, t(0)),
    rec("response_item", { type: "message", role: "developer", content: [{ type: "input_text", text: "<permissions instructions>never</permissions instructions>" }] }, t(1)),
    rec("turn_context", { turn_id: "turn-1", cwd, model: "gpt-5.6-sol", effort: "xhigh" }, t(1)),
    // The prompt as the API saw it …
    rec("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Count the lines" }] }, t(2)),
    // … and the same prompt again as a UI event (Codex logs both).
    rec("event_msg", { type: "user_message", message: "Count the lines", turn_id: "turn-1" }, t(2)),

    // Call 1: prose + a shell tool call.
    rec("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "I'll count them." }] }, t(3)),
    rec("response_item", { type: "function_call", name: "exec_command", call_id: "call_1", arguments: '{"cmd":"wc -l data.txt"}' }, t(3)),
    rec("response_item", { type: "function_call_output", call_id: "call_1", output: "2 data.txt" }, t(4)),
    tokenCount(t(4), { input: 20000, output: 125 }),

    // Call 2: a plaintext reasoning summary + an apply_patch custom tool call.
    rec("event_msg", { type: "agent_reasoning", text: "The file has two lines; append one." }, t(5)),
    rec("response_item", { type: "custom_tool_call", name: "apply_patch", call_id: "call_2", input: "*** Begin Patch\n*** Update File: data.txt\n+c\n*** End Patch" }, t(5)),
    rec("response_item", { type: "custom_tool_call_output", call_id: "call_2", output: "Success" }, t(6)),
    tokenCount(t(6), { input: 20500, cached: 19200, output: 92, reasoning: 43 }),

    // Call 3: the final answer.
    rec("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Now 3 lines." }] }, t(7)),
    tokenCount(t(7), { input: 20700, cached: 20224, output: 22 }),
    rec("event_msg", { type: "task_complete", turn_id: "turn-1" }, t(8)),
  ];
}

function writeRollout(home, records, { day = "01", sessionId, archived = false } = {}) {
  const dir = archived
    ? path.join(home, "archived_sessions")
    : path.join(home, "sessions", "2026", "06", day);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-06-${day}T00-00-00-${sessionId}.jsonl`);
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

/** A CODEX_HOME containing one rollout for REPO, ready to point env at. */
function buildHome({ cwd = REPO, sessionId = "aaaa1111-2222-3333-4444-555555555555" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "asa-codex-"));
  const file = writeRollout(home, rolloutRecords({ sessionId, cwd }), { sessionId });
  return { home, file, env: { CODEX_HOME: home }, sessionId };
}

// ── locations ─────────────────────────────────────────────────────────────────

test("codexHome honors CODEX_HOME and defaults to ~/.codex", () => {
  assert.equal(codexHome({ CODEX_HOME: "/tmp/cx" }), "/tmp/cx");
  assert.equal(codexHome({}), path.join(os.homedir(), ".codex"));
  assert.equal(sessionsRoot({ CODEX_HOME: "/tmp/cx" }), "/tmp/cx/sessions");
});

test("listRolloutFiles walks the date-partitioned tree and archived sessions", () => {
  const { home, env } = buildHome();
  writeRollout(home, rolloutRecords({ sessionId: "bbbb", day: "02" }), { sessionId: "bbbb", day: "02" });
  writeRollout(home, rolloutRecords({ sessionId: "cccc" }), { sessionId: "cccc", archived: true });

  const files = listRolloutFiles(env);
  assert.equal(files.length, 3);
  assert.ok(files.some((f) => f.includes("/2026/06/02/")));
  assert.ok(files.some((f) => f.includes("archived_sessions")));
});

test("readSessionMeta reads cwd and git from the first record only", () => {
  const { file } = buildHome();
  const meta = readSessionMeta(file);
  assert.equal(meta.cwd, REPO);
  assert.equal(meta.git.branch, "main");
  assert.equal(meta.cli_version, "0.145.0");
});

// ── project resolution (no encoded folder — matches recorded cwd) ─────────────

test("resolveProject matches the cwd recorded in session_meta", () => {
  const { env } = buildHome();
  const res = resolveProject({ cwd: REPO, env });
  assert.equal(res.ok, true);
  assert.equal(res.projectPath, REPO);
  assert.equal(res.projectDir, REPO); // for Codex the project IS the real path
  assert.equal(res.sessions, 1);
  assert.match(res.method, /session_meta\.cwd/);
});

test("resolveProject finds the nearest recorded ancestor of a subdirectory", () => {
  const { env } = buildHome();
  const res = resolveProject({ cwd: path.join(REPO, "src", "deep"), env });
  assert.equal(res.ok, true);
  assert.equal(res.projectPath, REPO);
  assert.match(res.method, /parent of cwd/);
});

test("resolveProject also matches when sessions ran below the requested root", () => {
  const { env } = buildHome({ cwd: path.join(REPO, "packages", "api") });
  const res = resolveProject({ cwd: REPO, env });
  assert.equal(res.ok, true);
  assert.equal(res.projectPath, REPO);
  assert.match(res.method, /below cwd/);
});

test("resolveProject fails with a typed error for an unrelated directory", () => {
  const { env } = buildHome();
  const res = resolveProject({ cwd: "/Users/you/elsewhere", env });
  assert.equal(res.ok, false);
  assert.equal(res.code, "PROJECT_NOT_FOUND");
  assert.ok(res.tried.length > 0);
});

// ── session index ─────────────────────────────────────────────────────────────

test("indexSessions summarizes rollouts and counts one loop per model call", () => {
  const { env } = buildHome();
  const sessions = indexSessions(REPO, {}, env);
  assert.equal(sessions.length, 1);
  const s = sessions[0];
  assert.equal(s.firstPrompt, "Count the lines");
  // Three token_count events == three LLM calls.
  assert.equal(s.mainLoops, 3);
  assert.equal(s.subAgents, 0); // Codex writes no sub-agent transcripts
  assert.equal(s.gitBranch, "main");
  assert.equal(s.model, "gpt-5.6-sol");
  assert.equal(s.num, 1);
});

test("indexSessions excludes sessions from other projects", () => {
  const { home, env } = buildHome();
  writeRollout(home, rolloutRecords({ sessionId: "other", cwd: "/Users/you/other-repo", day: "03" }), {
    sessionId: "other",
    day: "03",
  });
  assert.equal(indexSessions(REPO, {}, env).length, 1);
  assert.equal(indexSessions("/Users/you/other-repo", {}, env).length, 1);
  assert.equal(indexSessions(null, {}, env).length, 2);
});

test("indexSessions numbers by creation order and lists newest activity first", () => {
  const { home, env } = buildHome({ sessionId: "old11111" });
  writeRollout(home, rolloutRecords({ sessionId: "new22222", day: "05" }), { sessionId: "new22222", day: "05" });

  const sessions = indexSessions(REPO, {}, env);
  assert.equal(sessions[0].sessionId, "new22222"); // newest first for display
  assert.equal(sessions[0].num, 2); // but stable creation-order numbering
  assert.equal(sessions[1].num, 1);
});

test("indexSessions applies search and limit filters", () => {
  const { env } = buildHome();
  assert.equal(indexSessions(REPO, { search: "count" }, env).length, 1);
  assert.equal(indexSessions(REPO, { search: "nonexistent" }, env).length, 0);
  assert.equal(indexSessions(REPO, { limit: 0 }, env).length, 0);
});

test("selectSession picks by stable number and by id prefix", () => {
  const { env, sessionId } = buildHome();
  // selectSession reads the default env, so point it at the fixture home.
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = env.CODEX_HOME;
  try {
    assert.equal(selectSession(REPO, { selector: "1" }).session.sessionId, sessionId);
    assert.equal(selectSession(REPO, { selector: sessionId.slice(0, 8) }).session.sessionId, sessionId);
    assert.equal(selectSession(REPO, { latest: true }).session.sessionId, sessionId);
    assert.equal(selectSession(REPO, { selector: "99" }).code, "INDEX_OUT_OF_RANGE");
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  }
});

// ── translation into the shared event model ───────────────────────────────────

test("loadSession groups one loop per token_count with the model and usage", () => {
  const { file } = buildHome();
  const s = loadSession(file);

  assert.equal(s.provider, "codex");
  assert.equal(s.main.turns.length, 3);
  assert.equal(s.subagents.length, 0);
  assert.equal(s.spawns.length, 0);
  assert.equal(s.meta.model, "gpt-5.6-sol");
  assert.equal(s.meta.contextWindow, 258400);
  assert.equal(s.main.turns[0].model, "gpt-5.6-sol");
  assert.equal(s.main.turns[2].stopReason, "end_turn");
  assert.equal(s.main.turns[0].stopReason, "tool_use");
});

test("usage maps to Claude field names without double-counting cached input", () => {
  const { file } = buildHome();
  const s = loadSession(file);
  const u = s.main.turns[1].usage;

  // Codex counts cached tokens INSIDE input_tokens; we split them so the shared
  // "context in" sum (input + cache_read + cache_create) stays truthful.
  assert.equal(u.cache_read_input_tokens, 19200);
  assert.equal(u.input_tokens, 20500 - 19200);
  const ctxIn = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
  assert.equal(ctxIn, 20500);
  assert.equal(u.output_tokens, 92);
  assert.equal(u.reasoning_output_tokens, 43);
});

test("function_call and custom_tool_call become tool_use paired with their output", () => {
  const { file } = buildHome();
  const s = loadSession(file);
  const pv = getProvider("codex");
  const steps = pv.buildTranscript(s, "main").steps;

  const exec = steps[0].toolCalls[0];
  assert.equal(exec.name, "exec_command");
  assert.deepEqual(exec.input, { cmd: "wc -l data.txt" }); // JSON arguments parsed
  assert.equal(exec.result.text, "2 data.txt");
  assert.equal(exec.result.isError, false);

  const patch = steps[1].toolCalls[0];
  assert.equal(patch.name, "apply_patch");
  assert.match(patch.input.input, /Begin Patch/); // raw patch text, not JSON
  assert.equal(patch.result.text, "Success");
});

test("content-block tool output is flattened and images are not inlined", () => {
  const sessionId = "blocks11-2222-3333-4444-555555555555";
  const records = rolloutRecords({ sessionId }).map((r) => {
    if (r.payload?.type === "function_call_output") {
      return {
        ...r,
        payload: {
          ...r.payload,
          // Codex sometimes returns an array of content blocks instead of a string,
          // and computer-use runs include huge base64 screenshots.
          output: [
            { type: "input_text", text: "Script completed" },
            { type: "input_image", image_url: "data:image/png;base64," + "A".repeat(5000) },
            { type: "input_text", text: "Output: 2" },
          ],
        },
      };
    }
    return r;
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "asa-codex-blk-"));
  const file = writeRollout(home, records, { sessionId });

  const steps = getProvider("codex").buildTranscript(loadSession(file), "main").steps;
  const result = steps[0].toolCalls[0].result.text;
  assert.equal(result, "Script completed\n[image omitted]\nOutput: 2");
  assert.ok(!result.includes("base64"));
});

test("agent_reasoning becomes the readable thinking block", () => {
  const { file } = buildHome();
  const pv = getProvider("codex");
  const steps = pv.buildTranscript(loadSession(file), "main").steps;

  assert.deepEqual(steps[1].thinking, ["The file has two lines; append one."]);
  assert.equal(steps[0].text, "I'll count them.");
  assert.equal(steps[2].text, "Now 3 lines.");
});

test("a typed prompt logged twice by Codex appears once in the context", () => {
  const { file } = buildHome();
  const s = loadSession(file);

  // One typed prompt recorded, not two.
  assert.equal(s.userPrompts.length, 1);
  const prompts = extractPrompts(file);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].kind, "typed");
  assert.equal(prompts[0].content, "Count the lines");

  const ctx = getProvider("codex").getContext(s, 1, "main", "full");
  const users = ctx.fullPrompt.messages.filter(
    (m) => typeof m.content === "string" && m.content === "Count the lines"
  );
  assert.equal(users.length, 1);
});

test("the full prompt includes Codex's verbatim base_instructions as system", () => {
  const { file } = buildHome();
  const s = loadSession(file);
  const ctx = getProvider("codex").getContext(s, 2, "main", "full");

  const system = ctx.fullPrompt.messages.find((m) => m.role === "system");
  assert.equal(system.subtype, "base_instructions");
  assert.match(system.content, /You are Codex/);
  // Unlike Claude, the system prompt is not missing — only tool schemas are.
  assert.deepEqual(ctx.fullPrompt.systemEstimate.missing, ["full_tool_json_schemas"]);
});

test("compaction restarts the chain from Codex's replacement_history", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "asa-codex-c-"));
  const sessionId = "compact11-2222-3333-4444-555555555555";
  const base = rolloutRecords({ sessionId });
  const t = (s) => `2026-06-01T00:01:${String(s).padStart(2, "0")}.000Z`;
  const records = [
    ...base,
    rec(
      "compacted",
      {
        message: "",
        replacement_history: [
          { role: "user", content: [{ type: "input_text", text: "SUMMARY of earlier work" }] },
        ],
      },
      t(0)
    ),
    rec("event_msg", { type: "context_compacted" }, t(0)),
    rec("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Continuing." }] }, t(1)),
    tokenCount(t(1), { input: 5000, output: 10 }),
  ];
  writeRollout(home, records, { sessionId });
  const file = path.join(
    home,
    "sessions/2026/06/01",
    `rollout-2026-06-01T00-00-00-${sessionId}.jsonl`
  );

  const s = loadSession(file);
  assert.equal(s.main.turns.length, 4);

  const pv = getProvider("codex");
  const before = pv.getContext(s, 3, "main", "full");
  const after = pv.getContext(s, 4, "main", "full");

  // The post-compaction loop sees the replacement history, not the original
  // conversation — but it still sees the system prompt, which Codex re-sends on
  // every request. Dropping it would under-report the context by its full size.
  const roles = after.fullPrompt.messages.map((m) => m.subtype ?? m.role);
  assert.deepEqual(roles.slice(0, 2), ["base_instructions", "compact_boundary"]);
  assert.match(after.fullPrompt.messages[0].content, /You are Codex/);
  assert.ok(after.fullPrompt.messages.some((m) => m.content === "SUMMARY of earlier work"));
  assert.ok(after.fullPrompt.stats.messageCount < before.fullPrompt.stats.messageCount);
  assert.ok(!after.fullPrompt.messages.some((m) => m.content === "Count the lines"));
});

test("a web search with no call record is still surfaced as a tool call", () => {
  const sessionId = "search11-2222-3333-4444-555555555555";
  const t = "2026-06-01T00:00:03.500Z";
  const records = [];
  for (const r of rolloutRecords({ sessionId })) {
    records.push(r);
    // Many Codex sessions log a search ONLY as this event — no function_call.
    if (r.payload?.type === "function_call_output" && r.payload.call_id === "call_1") {
      records.push(
        rec(
          "event_msg",
          {
            type: "web_search_end",
            call_id: "call_search_x",
            action: { type: "search", queries: ["how to count lines", "wc usage"] },
            results: [{ domain: "example.com", snippet: "use wc -l" }],
          },
          t
        )
      );
    }
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "asa-codex-ws-"));
  const file = writeRollout(home, records, { sessionId });

  const calls = getProvider("codex")
    .buildTranscript(loadSession(file), "main")
    .steps.flatMap((s) => s.toolCalls);
  const search = calls.find((c) => c.name === "web_search");
  assert.ok(search, "the search should appear as a tool call");
  assert.equal(search.input.query, "how to count lines | wc usage");
  assert.match(search.result.text, /use wc -l/);
});

test("a web search already recorded as a real call is not duplicated", () => {
  const sessionId = "search22-2222-3333-4444-555555555555";
  const t = "2026-06-01T00:00:03.500Z";
  const records = [];
  for (const r of rolloutRecords({ sessionId })) {
    // The real call carries the same call_id, and its output has the results;
    // the web_search_end event is then only telemetry.
    if (r.payload?.type === "function_call_output" && r.payload.call_id === "call_1") {
      records.push(
        rec("event_msg", { type: "web_search_end", call_id: "call_1", action: { type: "search", queries: ["q"] }, results: [] }, t)
      );
    }
    records.push(r);
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "asa-codex-ws2-"));
  const file = writeRollout(home, records, { sessionId });

  const calls = getProvider("codex")
    .buildTranscript(loadSession(file), "main")
    .steps.flatMap((s) => s.toolCalls);
  const ids = calls.map((c) => c.id);
  assert.equal(ids.length, new Set(ids).size, "no duplicate tool call ids");
  assert.equal(calls.filter((c) => c.id === "call_1").length, 1);
  // The real output wins, not the telemetry stand-in.
  assert.equal(calls.find((c) => c.id === "call_1").result.text, "2 data.txt");
});

test("a rate-limit-only token_count does not split a loop or drop its usage", () => {
  const sessionId = "ratelim1-2222-3333-4444-555555555555";
  const records = [];
  for (const r of rolloutRecords({ sessionId })) {
    // Inject a usage-free token_count (info: null — a rate-limit heartbeat)
    // right before the real one that closes the first model call.
    if (r.payload?.type === "token_count" && records.every((x) => x.payload?.type !== "token_count")) {
      records.push({
        timestamp: r.timestamp,
        type: "event_msg",
        payload: { type: "token_count", info: null, rate_limits: { primary: { used_percent: 2 } } },
      });
    }
    records.push(r);
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "asa-codex-rl-"));
  const file = writeRollout(home, records, { sessionId });

  const s = loadSession(file);
  assert.equal(s.main.turns.length, 3); // still 3 loops, not 4
  assert.equal(s.main.turns[0].usage.output_tokens, 125); // usage still attached
  assert.equal(s.main.turns[0].toolUses[0].name, "exec_command");
});

test("the listed loop count matches what opening the session shows", () => {
  // Codex re-emits duplicate and usage-free token_count events; counting those
  // directly made `ls` over-report by ~30% versus the rendered transcript.
  const sessionId = "dupes111-2222-3333-4444-555555555555";
  const records = [];
  for (const r of rolloutRecords({ sessionId })) {
    records.push(r);
    if (r.payload?.type === "token_count") {
      records.push(JSON.parse(JSON.stringify(r))); // Codex repeats the same event
      records.push({ timestamp: r.timestamp, type: "event_msg", payload: { type: "token_count", info: null } });
    }
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "asa-codex-cnt-"));
  const file = writeRollout(home, records, { sessionId });

  const listed = indexSessions(REPO, {}, { CODEX_HOME: home })[0];
  const opened = loadSession(file).main.turns.length;
  assert.equal(opened, 3);
  assert.equal(listed.mainLoops, opened);
});

test("a user message sent mid-call does not discard that call's usage", () => {
  // A steering message typed while the model is still working belongs to the
  // NEXT call; closing the in-flight call on it threw away the usage that the
  // following token_count reported.
  const sessionId = "steer111-2222-3333-4444-555555555555";
  const records = [];
  for (const r of rolloutRecords({ sessionId })) {
    if (r.payload?.type === "token_count" && records.every((x) => x.payload?.type !== "token_count")) {
      records.push(
        rec(
          "response_item",
          { type: "message", role: "user", content: [{ type: "input_text", text: "actually, hurry up" }] },
          r.timestamp
        )
      );
    }
    records.push(r);
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "asa-codex-steer-"));
  const file = writeRollout(home, records, { sessionId });

  const s = loadSession(file);
  assert.equal(s.main.turns.length, 3, "the steering message must not split the call");
  assert.ok(s.main.turns[0].usage, "usage must survive");
  assert.equal(s.main.turns[0].usage.output_tokens, 125);

  // …and it still reaches the model, as an input to the following loop.
  const steps = getProvider("codex").buildTranscript(s, "main").steps;
  assert.ok(
    steps.slice(1).some((st) => st.inputs.some((i) => i.content.includes("hurry up"))),
    "the message should appear as input to a later loop"
  );
});

test("a JSONL line that parses to null does not crash the listing", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "asa-codex-null-"));
  const sessionId = "nulline1-2222-3333-4444-555555555555";
  const dir = path.join(home, "sessions", "2026", "06", "01");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-06-01T00-00-00-${sessionId}.jsonl`);
  // `null` and `42` are valid JSON but not records — they must be skipped, not
  // dereferenced (which would throw out of indexSessions and kill the CLI).
  const lines = [...rolloutRecords({ sessionId }).map((r) => JSON.stringify(r)), "null", "42"];
  fs.writeFileSync(file, lines.join("\n") + "\n");

  const sessions = indexSessions(REPO, {}, { CODEX_HOME: home });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].mainLoops, 3);
});

test("malformed and unknown records are tolerated, not fatal", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "asa-codex-bad-"));
  const sessionId = "bad11111-2222-3333-4444-555555555555";
  const dir = path.join(home, "sessions", "2026", "06", "01");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-06-01T00-00-00-${sessionId}.jsonl`);
  const lines = [
    ...rolloutRecords({ sessionId }).map((r) => JSON.stringify(r)),
    JSON.stringify(rec("event_msg", { type: "some_future_event", detail: 1 }, "2026-06-01T00:00:09.000Z")),
    "{not valid json", // a half-written line, as in a live session
  ];
  fs.writeFileSync(file, lines.join("\n") + "\n");

  const s = loadSession(file);
  assert.equal(s.main.turns.length, 3);
  assert.equal(indexSessions(REPO, {}, { CODEX_HOME: home })[0].mainLoops, 3);
});

test("translateRollout emits a linear parent chain with unique uuids", () => {
  const events = translateRollout(rolloutRecords({ sessionId: "x" }));
  const uuids = new Set(events.map((e) => e.uuid));
  assert.equal(uuids.size, events.length);
  assert.equal(events[0].parentUuid, null);
  for (let i = 1; i < events.length; i++) {
    assert.equal(events[i].parentUuid, events[i - 1].uuid);
  }
});

// ── provider registry ─────────────────────────────────────────────────────────

test("provider registry exposes claude and codex, defaulting to claude", () => {
  assert.deepEqual(PROVIDER_IDS.sort(), ["claude", "codex"]);
  assert.equal(getProvider().id, "claude");
  assert.equal(getProvider("codex").id, "codex");
  assert.equal(getProvider("nope"), null);
});

test("provider capabilities describe what each format supports", () => {
  assert.deepEqual(getProvider("claude").capabilities, {
    subagents: true,
    reasoning: "full",
    exactSystemPrompt: false,
  });
  assert.deepEqual(getProvider("codex").capabilities, {
    subagents: false,
    reasoning: "summary",
    exactSystemPrompt: true,
  });
});

test("resolveProviderName: flag beats env, and conflicts are rejected", () => {
  assert.equal(resolveProviderName({}, {}).id, "claude");
  assert.equal(resolveProviderName({ codex: true }, {}).id, "codex");
  assert.equal(resolveProviderName({ claude: true }, {}).id, "claude");
  assert.equal(resolveProviderName({ provider: "codex" }, {}).id, "codex");

  // Explicit flag wins over the environment default.
  assert.equal(resolveProviderName({ claude: true }, { AGENT_ANALYZER_PROVIDER: "codex" }).id, "claude");
  assert.equal(resolveProviderName({}, { AGENT_ANALYZER_PROVIDER: "codex" }).id, "codex");

  assert.equal(resolveProviderName({ claude: true, codex: true }, {}).code, "CONFLICT");
  assert.equal(resolveProviderName({ provider: "gemini" }, {}).code, "UNKNOWN");
  assert.equal(resolveProviderName({}, { AGENT_ANALYZER_PROVIDER: "gemini" }).code, "UNKNOWN");
});

// ── CLI end-to-end ────────────────────────────────────────────────────────────

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "bin", "agent-analyzer.mjs");

function runCli(args, env = {}) {
  try {
    const stdout = execFileSync("node", [BIN, ...args], {
      // Drop any ambient provider/home settings so the run is hermetic.
      env: { ...process.env, AGENT_ANALYZER_PROVIDER: "", CODEX_HOME: "", ...env },
      encoding: "utf8",
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

test("CLI --codex reads Codex sessions for the project", () => {
  const { env } = buildHome();
  const r = runCli(["--codex", "--project", REPO, "ls"], env);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /\[Codex\]/);
  assert.match(r.stdout, /Count the lines/);
  // Codex has no sub-agents, so the list shows the model instead of a Subs column.
  assert.match(r.stdout, /Model/);
  assert.match(r.stdout, /gpt-5\.6-sol/);
});

test("CLI where reports the provider and how it resolved", () => {
  const { env } = buildHome();
  const r = runCli(["--codex", "--project", REPO, "where", "--json"], env);
  assert.equal(r.status, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.provider, "codex");
  assert.equal(j.projectRoot, REPO);
  assert.equal(j.sessions, 1);
});

test("CLI loops and turns work on a Codex session", () => {
  const { env } = buildHome();
  const loops = runCli(["--codex", "--project", REPO, "loops", "--latest", "--json"], env);
  assert.equal(loops.status, 0);
  assert.equal(JSON.parse(loops.stdout).totals.main, 3);

  const turns = runCli(["--codex", "--project", REPO, "turns", "--latest", "--json"], env);
  const rows = JSON.parse(turns.stdout);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0].tools, ["exec_command"]);
  assert.equal(rows[1].contextInTokens, 20500);
});

test("CLI rejects --claude with --codex", () => {
  const r = runCli(["--claude", "--codex", "ls"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /either --claude or --codex/);
});

test("CLI rejects an unknown provider", () => {
  const r = runCli(["--provider", "gemini", "ls"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unknown provider/);
});

test("AGENT_ANALYZER_PROVIDER selects Codex without a flag", () => {
  const { env } = buildHome();
  const r = runCli(["--project", REPO, "where", "--json"], { ...env, AGENT_ANALYZER_PROVIDER: "codex" });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).provider, "codex");
});

test("CLI help documents both providers", () => {
  const r = runCli(["--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--claude \/ --codex/);
  assert.match(r.stdout, /CODEX_HOME/);
});

test("both providers satisfy the same interface", () => {
  const methods = [
    "resolveProject",
    "indexSessions",
    "selectSession",
    "loadSession",
    "extractPrompts",
    "getContext",
    "buildLoopReport",
    "buildTranscript",
  ];
  for (const id of PROVIDER_IDS) {
    const pv = getProvider(id);
    assert.equal(typeof pv.label, "string", `${id} label`);
    for (const m of methods) {
      assert.equal(typeof pv[m], "function", `${id}.${m} should be callable`);
    }
  }
});
