import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  encodeProjectPath,
  resolveProject,
  claudeHome,
  projectsRoot,
} from "../scripts/lib/project-resolver.mjs";

// ── encoding (spec §3.1) ──────────────────────────────────────────────────────

test("encodeProjectPath: slashes, spaces, ~ and _ all become -", () => {
  assert.equal(
    encodeProjectPath("/Users/chiranjibipoudyal/programming/learn/WETH10"),
    "-Users-chiranjibipoudyal-programming-learn-WETH10"
  );
});

test("encodeProjectPath: underscore becomes dash (side_projects)", () => {
  assert.equal(
    encodeProjectPath("/Users/x/programming/side_projects/auoditr"),
    "-Users-x-programming-side-projects-auoditr"
  );
});

test("encodeProjectPath: tildes and spaces (iCloud~md~obsidian, Mobile Documents)", () => {
  assert.equal(
    encodeProjectPath("/Users/x/Library/Mobile Documents/iCloud~md~obsidian/Documents/my-vault"),
    "-Users-x-Library-Mobile-Documents-iCloud-md-obsidian-Documents-my-vault"
  );
});

test("encodeProjectPath: leading slash becomes leading dash", () => {
  assert.equal(encodeProjectPath("/a"), "-a");
});

test("encodeProjectPath: dots are preserved (unverified vs real Claude — documents current behavior)", () => {
  // No dotted paths existed on disk to confirm Claude's behavior; the spec
  // regex does not touch dots. This test pins the current contract so a future
  // change is deliberate.
  assert.equal(encodeProjectPath("/Users/x/my.app"), "-Users-x-my.app");
});

// ── home/root helpers ─────────────────────────────────────────────────────────

test("claudeHome honors CLAUDE_HOME override", () => {
  assert.equal(claudeHome({ CLAUDE_HOME: "/custom/home" }), "/custom/home");
  assert.equal(claudeHome({}), path.join(os.homedir(), ".claude"));
});

test("projectsRoot is <claudeHome>/projects", () => {
  assert.equal(projectsRoot({ CLAUDE_HOME: "/h" }), path.join("/h", "projects"));
});

// ── hermetic fixture harness ──────────────────────────────────────────────────

/** Build an isolated CLAUDE_HOME with given project folders + optional sessions. */
function makeHome(projects) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "csa-test-"));
  const root = path.join(home, "projects");
  fs.mkdirSync(root, { recursive: true });
  for (const [folder, opts = {}] of Object.entries(projects)) {
    const dir = path.join(root, folder);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, cwd] of Object.entries(opts.sessions ?? {})) {
      const line = JSON.stringify({ type: "user", cwd }) + "\n";
      fs.writeFileSync(path.join(dir, `${name}.jsonl`), line);
    }
  }
  return { home, root };
}

const REPO = "/Users/me/code/myrepo";
const ENCODED = encodeProjectPath(REPO); // -Users-me-code-myrepo

// ── resolution order (spec §3.2) ──────────────────────────────────────────────

test("resolves via encode(cwd) when the folder exists", () => {
  const { home } = makeHome({ [ENCODED]: { sessions: { s1: REPO } } });
  const res = resolveProject({ cwd: REPO, env: { CLAUDE_HOME: home } });
  assert.equal(res.ok, true);
  assert.equal(res.method, "encode(cwd)");
  assert.equal(res.projectPath, REPO);
  assert.equal(res.sessions, 1);
});

test("resolves via parent walk from a deep subdirectory", () => {
  const { home } = makeHome({ [ENCODED]: {} });
  const res = resolveProject({
    cwd: path.join(REPO, "contracts/external/gvToken"),
    env: { CLAUDE_HOME: home },
  });
  assert.equal(res.ok, true);
  assert.equal(res.method, "parent walk (3 levels up from cwd)");
  assert.equal(res.levels, 3);
});

test("detects when cwd is already inside the claude projects dir", () => {
  const { home, root } = makeHome({ [ENCODED]: { sessions: { s1: REPO } } });
  const res = resolveProject({
    cwd: path.join(root, ENCODED, "memory"),
    env: { CLAUDE_HOME: home },
  });
  assert.equal(res.ok, true);
  assert.equal(res.method, "inside claude projects dir");
  // real path recovered from recorded event.cwd
  assert.equal(res.projectPath, REPO);
});

test("CLAUDE_ANALYZER_PROJECT_DIR overrides cwd resolution", () => {
  const { home, root } = makeHome({ [ENCODED]: {} });
  const target = path.join(root, ENCODED);
  const res = resolveProject({
    cwd: "/somewhere/unrelated",
    env: { CLAUDE_HOME: home, CLAUDE_ANALYZER_PROJECT_DIR: target },
  });
  assert.equal(res.ok, true);
  assert.equal(res.method, "CLAUDE_ANALYZER_PROJECT_DIR");
  assert.equal(res.projectDir, target);
});

test("--project (encoded) wins and records the real path", () => {
  const { home } = makeHome({ [ENCODED]: {} });
  const res = resolveProject({ cwd: "/elsewhere", project: REPO, env: { CLAUDE_HOME: home } });
  assert.equal(res.ok, true);
  assert.equal(res.method, "explicit --project (encoded)");
  assert.equal(res.projectPath, REPO);
});

test("fallback cwd scan matches recorded event.cwd by prefix", () => {
  // Folder name intentionally does NOT match encode(cwd) — only the recorded
  // event.cwd does, exercising the scan path.
  const { home } = makeHome({
    "weirdly-named-folder": { sessions: { s1: REPO } },
  });
  const res = resolveProject({
    cwd: path.join(REPO, "src"),
    env: { CLAUDE_HOME: home },
  });
  assert.equal(res.ok, true);
  assert.equal(res.method, "cwd scan (event.cwd match)");
  assert.equal(res.projectPath, REPO);
});

test("ambiguous scan (two folders match) returns AMBIGUOUS error", () => {
  const { home } = makeHome({
    "folder-a": { sessions: { s1: REPO } },
    "folder-b": { sessions: { s1: REPO } },
  });
  const res = resolveProject({ cwd: REPO, env: { CLAUDE_HOME: home } });
  assert.equal(res.ok, false);
  assert.equal(res.code, "AMBIGUOUS");
  assert.equal(res.candidates.length, 2);
});

test("no match anywhere returns PROJECT_NOT_FOUND with tried list", () => {
  const { home } = makeHome({});
  const res = resolveProject({ cwd: "/no/claude/here", env: { CLAUDE_HOME: home } });
  assert.equal(res.ok, false);
  assert.equal(res.code, "PROJECT_NOT_FOUND");
  assert.ok(Array.isArray(res.tried));
});

test("--project that does not exist returns PROJECT_NOT_FOUND", () => {
  const { home } = makeHome({});
  const res = resolveProject({ project: "/nope/missing", env: { CLAUDE_HOME: home } });
  assert.equal(res.ok, false);
  assert.equal(res.code, "PROJECT_NOT_FOUND");
});
