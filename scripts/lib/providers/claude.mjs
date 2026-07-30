/**
 * Claude Code provider: the original behavior, behind the provider interface.
 *
 * This is a thin adapter — all the logic still lives in the shared lib modules,
 * which were written against Claude's format. It exists so `agent-analyzer.mjs` and
 * `serve.mjs` can talk to one interface and not branch on provider.
 */

import { resolveProject as resolveClaudeProject, claudeHome, projectsRoot } from "../project-resolver.mjs";
import { indexSessions, selectSession } from "../session-index.mjs";
import { loadSession, extractPrompts, getContext } from "../session-loader.mjs";
import { buildLoopReport } from "../loop-report.mjs";
import { buildTranscript } from "../transcript.mjs";

export default {
  id: "claude",
  label: "Claude Code",
  flag: "--claude",
  homeEnvVar: "CLAUDE_HOME",
  projectEnvVar: "CLAUDE_ANALYZER_PROJECT_DIR",

  capabilities: {
    // Claude writes separate sub-agent transcripts we can drill into.
    subagents: true,
    // Thinking blocks are logged verbatim.
    reasoning: "full",
    // The base system prompt is NOT in the log.
    exactSystemPrompt: false,
  },

  home: claudeHome,
  root: projectsRoot,
  resolveProject: (opts) => resolveClaudeProject(opts),
  indexSessions,
  selectSession,
  loadSession,
  extractPrompts,
  getContext,
  buildLoopReport,
  buildTranscript,
};
