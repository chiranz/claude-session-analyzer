/**
 * Provider registry. One interface, two backends: Claude Code sessions
 * (`~/.claude/projects/...`) and Codex rollouts (`~/.codex/sessions/...`).
 *
 * Claude is the default; `--codex` selects the other. Everything above this
 * layer (the CLI, the web server, the UI) works against the returned object and
 * never branches on storage format.
 */

import claude from "./claude.mjs";
import * as codex from "./codex.mjs";
import { getContext } from "../session-loader.mjs";
import { buildLoopReport } from "../loop-report.mjs";
import { buildTranscript } from "../transcript.mjs";

/**
 * Codex sessions are translated into Claude-shaped events at load time, so the
 * shared transcript / loop-report / context builders work on them as-is.
 */
const codexProvider = {
  id: "codex",
  label: "Codex",
  flag: "--codex",
  homeEnvVar: "CODEX_HOME",
  projectEnvVar: "CODEX_ANALYZER_PROJECT_DIR",

  capabilities: {
    // Codex writes no separate sub-agent transcripts.
    subagents: false,
    // Reasoning items are encrypted; `agent_reasoning` summaries are what we get.
    reasoning: "summary",
    // session_meta.base_instructions is the verbatim system prompt.
    exactSystemPrompt: true,
  },

  home: codex.codexHome,
  root: codex.sessionsRoot,
  resolveProject: codex.resolveProject,
  indexSessions: codex.indexSessions,
  selectSession: codex.selectSession,
  loadSession: codex.loadSession,
  extractPrompts: codex.extractPrompts,
  getContext,
  buildLoopReport,
  buildTranscript,
};

const PROVIDERS = { claude, codex: codexProvider };

export const PROVIDER_IDS = Object.keys(PROVIDERS);
export const DEFAULT_PROVIDER = "claude";

/** @returns the provider object, or null for an unknown id. */
export function getProvider(id = DEFAULT_PROVIDER) {
  return PROVIDERS[id] ?? null;
}

/**
 * Decide which provider to use from parsed flags and the environment.
 * Precedence: explicit flag > AGENT_ANALYZER_PROVIDER env > claude.
 *
 * @returns {{ ok: true, id }} | {{ ok: false, code, value }}
 */
export function resolveProviderName(flags = {}, env = process.env) {
  if (flags.claude && flags.codex) return { ok: false, code: "CONFLICT" };
  if (flags.codex) return { ok: true, id: "codex" };
  if (flags.claude) return { ok: true, id: "claude" };

  // `--provider codex` is accepted as an explicit long form.
  if (flags.provider) {
    const value = String(flags.provider).toLowerCase();
    if (!PROVIDERS[value]) return { ok: false, code: "UNKNOWN", value };
    return { ok: true, id: value };
  }

  const fromEnv = env.AGENT_ANALYZER_PROVIDER ? String(env.AGENT_ANALYZER_PROVIDER).toLowerCase() : null;
  if (fromEnv) {
    if (!PROVIDERS[fromEnv]) return { ok: false, code: "UNKNOWN", value: fromEnv };
    return { ok: true, id: fromEnv };
  }

  return { ok: true, id: DEFAULT_PROVIDER };
}

export { claude, codexProvider as codex };
