/**
 * Resolves "which Claude project folder?" from the current working directory.
 *
 * Implements spec §3: encoding algorithm + resolution order. Pure functions —
 * paths in, data out. No printing here; the CLI formats results and errors.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Maps an absolute project path to its `~/.claude/projects/` folder name.
 *
 * Spec §3.1: replace every `/`, space, `~`, and `_` with `-`. The leading `/`
 * becomes a leading `-`. Note: `.` (dot) handling is unverified against real
 * Claude data (no dotted paths existed to test); we follow the spec regex
 * exactly and rely on the cwd-scan fallback when the guess is wrong.
 */
export function encodeProjectPath(absolutePath) {
  return absolutePath.replace(/[/ ~_]/g, "-");
}

/** `~/.claude` unless CLAUDE_HOME overrides it (spec §8.5). */
export function claudeHome(env = process.env) {
  if (env.CLAUDE_HOME) return path.resolve(env.CLAUDE_HOME);
  return path.join(os.homedir(), ".claude");
}

/** `<claudeHome>/projects`. */
export function projectsRoot(env = process.env) {
  return path.join(claudeHome(env), "projects");
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function countSessions(projectDir) {
  try {
    return fs.readdirSync(projectDir).filter((f) => f.endsWith(".jsonl")).length;
  } catch {
    return 0;
  }
}

/**
 * Read the authoritative real project path from a session's recorded `event.cwd`.
 * The encoded folder name is lossy (every separator is `-`), so when we can't
 * track the real path through resolution we recover it from the transcript.
 */
function readRecordedCwd(projectDir) {
  let files;
  try {
    files = fs.readdirSync(projectDir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return null;
  }
  for (const file of files) {
    let content;
    try {
      content = fs.readFileSync(path.join(projectDir, file), "utf8");
    } catch {
      continue;
    }
    for (const line of content.split("\n")) {
      if (!line || line.indexOf('"cwd"') === -1) continue;
      try {
        const cwd = JSON.parse(line).cwd;
        if (typeof cwd === "string") return cwd;
      } catch {
        /* skip bad line */
      }
    }
  }
  return null;
}

/**
 * Is `cwd` already inside `<projects>/<encoded>/...`? If so, return the project
 * folder directly (spec resolution step 3). The user's "playground" case.
 */
function detectInsideProjects(cwd, root) {
  const rel = path.relative(root, cwd);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const [first] = rel.split(path.sep);
  if (!first) return null;
  const dir = path.join(root, first);
  return isDir(dir) ? dir : null;
}

/** Walk up from cwd, encoding each ancestor, until an encoded folder exists. */
function walkUp(cwd, root) {
  let cur = path.resolve(cwd);
  let levels = 0;
  // Cap the walk so we report a bounded "tried N parents" in errors.
  for (let i = 0; i < 64; i++) {
    const dir = path.join(root, encodeProjectPath(cur));
    if (isDir(dir)) return { dir, levels, path: cur };
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
    levels++;
  }
  return null;
}

/**
 * Last-resort scan: read each project's *.jsonl and match a recorded
 * `event.cwd` by prefix. Catches encoding mismatches and sessions started
 * elsewhere. Returns all matching folders (caller errors on >1).
 */
function scanByCwd(cwd, root, { maxLinesPerFile = 50 } = {}) {
  if (!isDir(root)) return [];
  const target = path.resolve(cwd);
  const matches = [];
  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name);
    if (!isDir(dir)) continue;
    let files;
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    let matched = false;
    for (const file of files) {
      if (matched) break;
      let content;
      try {
        content = fs.readFileSync(path.join(dir, file), "utf8");
      } catch {
        continue;
      }
      const lines = content.split("\n");
      const limit = Math.min(lines.length, maxLinesPerFile);
      for (let i = 0; i < limit; i++) {
        const line = lines[i];
        if (!line || line.indexOf('"cwd"') === -1) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        const eventCwd = evt.cwd;
        if (typeof eventCwd !== "string") continue;
        const resolved = path.resolve(eventCwd);
        if (target === resolved || target.startsWith(resolved + path.sep)) {
          matches.push(dir);
          matched = true;
          break;
        }
      }
    }
  }
  return matches;
}

/**
 * Resolve the Claude project folder for a working directory.
 *
 * Resolution order (spec §3.2, first match wins):
 *   1. opts.project           explicit override (--project)
 *   2. CLAUDE_ANALYZER_PROJECT_DIR        env override
 *   3. cwd already inside projects/<encoded>/  → that folder
 *   4. encode(cwd) exists
 *   5. walk up parents, encode each, until one exists
 *   6. scan *.jsonl for matching event.cwd (prefix)
 *
 * @returns {{ ok: true, projectDir, projectRoot, method, levels?, sessions }}
 *        | {{ ok: false, code, cwd, root, tried?, candidates? }}
 */
export function resolveProject(opts = {}) {
  const env = opts.env ?? process.env;
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const root = projectsRoot(env);

  const done = (projectDir, method, extra = {}) => {
    // Prefer a real project path tracked through resolution; otherwise recover
    // it from a recorded event.cwd (the encoded folder name is lossy).
    const projectPath = extra.projectPath ?? readRecordedCwd(projectDir) ?? null;
    delete extra.projectPath;
    return {
      ok: true,
      projectDir,
      projectPath,
      projectRoot: root,
      method,
      sessions: countSessions(projectDir),
      ...extra,
    };
  };

  // 1. --project
  if (opts.project) {
    const explicit = path.resolve(opts.project);
    // Accept either a Claude project folder directly, or a real repo path to encode.
    if (path.dirname(explicit) === root && isDir(explicit)) {
      return done(explicit, "explicit --project (claude dir)");
    }
    const encoded = path.join(root, encodeProjectPath(explicit));
    if (isDir(encoded)) return done(encoded, "explicit --project (encoded)", { projectPath: explicit });
    return {
      ok: false,
      code: "PROJECT_NOT_FOUND",
      cwd: explicit,
      root,
      tried: [`encode(${explicit})`],
    };
  }

  // 2. CLAUDE_ANALYZER_PROJECT_DIR
  if (env.CLAUDE_ANALYZER_PROJECT_DIR) {
    const dir = path.resolve(env.CLAUDE_ANALYZER_PROJECT_DIR);
    if (isDir(dir)) return done(dir, "CLAUDE_ANALYZER_PROJECT_DIR");
    return { ok: false, code: "PROJECT_NOT_FOUND", cwd: dir, root, tried: ["CLAUDE_ANALYZER_PROJECT_DIR"] };
  }

  // 3. already inside projects/<encoded>/
  const inside = detectInsideProjects(cwd, root);
  if (inside) return done(inside, "inside claude projects dir");

  // 4. encode(cwd)
  const direct = path.join(root, encodeProjectPath(cwd));
  if (isDir(direct)) return done(direct, "encode(cwd)", { projectPath: cwd });

  // 5. parent walk
  const walked = walkUp(cwd, root);
  if (walked) {
    const via =
      walked.levels === 0
        ? "encode(cwd)"
        : `parent walk (${walked.levels} level${walked.levels === 1 ? "" : "s"} up from cwd)`;
    return done(walked.dir, via, { levels: walked.levels, projectPath: walked.path });
  }

  // 6. fallback: scan recorded event.cwd
  const scanned = scanByCwd(cwd, root);
  if (scanned.length === 1) return done(scanned[0], "cwd scan (event.cwd match)");
  if (scanned.length > 1) {
    return {
      ok: false,
      code: "AMBIGUOUS",
      cwd,
      root,
      candidates: scanned.map((d) => path.basename(d)),
    };
  }

  // 7. fail
  return {
    ok: false,
    code: "PROJECT_NOT_FOUND",
    cwd,
    root,
    tried: ["encode(cwd)", "5 parent directories", "event.cwd scan"],
  };
}
