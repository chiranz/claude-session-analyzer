/**
 * Reconstructs the full cumulative prompt sent before each LLM call.
 * NOT in JSONL: Claude Code base system prompt + full tool JSON schemas.
 */

function parseHookStdout(stdout) {
  if (!stdout) return null;
  try {
    const parsed = JSON.parse(stdout);
    return parsed?.hookSpecificOutput?.additionalContext ?? null;
  } catch {
    return stdout;
  }
}

export function extractUserContentFull(event) {
  const c = event.message?.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";

  return c.map((block) => {
    if (block.type === "tool_result") {
      const body =
        typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((b) => b.text ?? JSON.stringify(b)).join("\n")
            : JSON.stringify(block.content, null, 2);
      return { type: "tool_result", tool_use_id: block.tool_use_id, content: body };
    }
    if (block.type === "text") return { type: "text", text: block.text };
    return block;
  });
}

export function normalizeAttachmentFull(event) {
  const a = event.attachment ?? {};
  const type = a.type ?? "unknown";

  if (type === "file") {
    const fp = a.filename ?? a.content?.file?.filePath ?? "?";
    return { type: "file", path: fp, content: a.content?.file?.content ?? "" };
  }
  if (type === "hook_additional_context") {
    const items = Array.isArray(a.content) ? a.content : [a.content];
    return { type: "hook_additional_context", content: items.join("\n\n---\n\n") };
  }
  if (type === "hook_success") {
    const parsed = parseHookStdout(a.stdout);
    return {
      type: "hook_success",
      hookName: a.hookName,
      content: parsed ?? a.stdout ?? "",
    };
  }
  if (type === "deferred_tools_delta") {
    return { type: "deferred_tools_delta", tools: a.addedNames ?? a.addedLines ?? [] };
  }
  if (type === "skill_listing") {
    return { type: "skill_listing", skillCount: a.skillCount, content: a.content ?? "" };
  }
  if (type === "agent_listing_delta") {
    return {
      type: "agent_listing_delta",
      agents: a.addedTypes ?? [],
      content: (a.addedLines ?? []).join("\n"),
    };
  }
  if (type === "mcp_instructions_delta") {
    return { type: "mcp_instructions_delta", names: a.addedNames ?? [], blocks: a.addedBlocks ?? [] };
  }
  if (type === "command_permissions") {
    return { type: "command_permissions", raw: a };
  }
  return { type, raw: a };
}

function mergeAssistantApiContent(chunks) {
  const blocks = [];
  for (const event of chunks) {
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b.type === "thinking") {
        blocks.push({ type: "thinking", thinking: b.thinking ?? "", signature: b.signature });
      } else if (b.type === "text") {
        blocks.push({ type: "text", text: b.text });
      } else if (b.type === "tool_use") {
        blocks.push({ type: "tool_use", id: b.id, name: b.name, input: b.input });
      } else {
        blocks.push(b);
      }
    }
  }
  return blocks;
}

export function buildFullPromptChain(firstAssistantEvent, byUuid) {
  const chain = [];
  let cur = firstAssistantEvent.parentUuid;
  while (cur && byUuid.has(cur)) {
    chain.unshift(byUuid.get(cur));
    cur = byUuid.get(cur).parentUuid;
  }
  return chain;
}

/** Deduplicate hook injections; drop raw hook_success when cleaner context exists. */
export function cleanMessages(messages) {
  const hasHookAdditional = messages.some(
    (m) => m.kind === "attachment" && m.content?.type === "hook_additional_context"
  );

  const seenHookChunks = new Set();
  const cleaned = [];

  for (const msg of messages) {
    if (msg.kind === "attachment") {
      const c = msg.content;
      if (c.type === "hook_success" && hasHookAdditional) continue;

      if (c.type === "hook_success" || c.type === "hook_additional_context") {
        const text = c.content ?? "";
        const chunks = text.split(/\n\n---\n\n/);
        const unique = chunks.filter((chunk) => {
          const key = chunk.trim().slice(0, 200);
          if (!key || seenHookChunks.has(key)) return false;
          seenHookChunks.add(key);
          return true;
        });
        if (!unique.length) continue;
        cleaned.push({
          ...msg,
          content: { type: "hook_context", hookName: c.hookName, content: unique.join("\n\n---\n\n") },
        });
        continue;
      }
    }
    cleaned.push(msg);
  }

  return cleaned;
}

export function chainToMessages(chain) {
  const messages = [];
  let i = 0;

  while (i < chain.length) {
    const node = chain[i];

    if (node.type === "assistant") {
      const requestId = node.requestId;
      const chunks = [];
      while (
        i < chain.length &&
        chain[i].type === "assistant" &&
        chain[i].requestId === requestId
      ) {
        chunks.push(chain[i]);
        i++;
      }
      messages.push({
        role: "assistant",
        requestId,
        timestamp: chunks[0]?.timestamp,
        content: mergeAssistantApiContent(chunks),
      });
      continue;
    }

    if (node.type === "user") {
      messages.push({
        role: "user",
        isMeta: !!node.isMeta,
        promptId: node.promptId ?? null,
        timestamp: node.timestamp,
        content: extractUserContentFull(node),
      });
      i++;
      continue;
    }

    if (node.type === "attachment") {
      messages.push({
        role: "user",
        kind: "attachment",
        timestamp: node.timestamp,
        content: normalizeAttachmentFull(node),
      });
      i++;
      continue;
    }

    if (node.type === "system") {
      messages.push({
        role: "system",
        subtype: node.subtype ?? null,
        timestamp: node.timestamp,
        content: node.content ?? "",
      });
      i++;
      continue;
    }

    i++;
  }

  return cleanMessages(messages);
}

/**
 * System section is a disclaimer only; injectors appear once in the message stream.
 *
 * What's missing depends on the provider: Claude Code never logs its base system
 * prompt, while Codex records the verbatim `base_instructions` in session_meta —
 * so for Codex the system prompt below is exact, and only tool schemas are absent.
 */
export function estimateSystemContext(_messages, provider = "claude") {
  if (provider === "codex") {
    return {
      note: "Codex logs its verbatim base_instructions in session_meta, so the system prompt below is exact. Tool JSON schemas are still not logged.",
      missing: ["full_tool_json_schemas"],
      parts: [],
    };
  }
  return {
    note: "Claude Code base system prompt is NOT logged in JSONL. Messages below are reconstructed from the parentUuid graph.",
    missing: ["claude_code_base_system_prompt", "full_tool_json_schemas"],
    parts: [],
  };
}

function contentToPlainText(content) {
  if (typeof content === "string") return content;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    return contentToPlainText([content]);
  }
  if (!Array.isArray(content)) return JSON.stringify(content, null, 2);

  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (block.type === "text") return block.text ?? "";
      if (block.type === "tool_result") {
        return `<tool_result tool_use_id="${block.tool_use_id}">\n${block.content}\n</tool_result>`;
      }
      if (block.type === "tool_use") {
        return `<tool_use id="${block.id}" name="${block.name}">\n${JSON.stringify(block.input, null, 2)}\n</tool_use>`;
      }
      if (block.type === "thinking") {
        return `<thinking>\n${block.thinking || "(encrypted/empty)"}\n</thinking>`;
      }
      if (block.type === "file") {
        return `<file path="${block.path}">\n${block.content}\n</file>`;
      }
      if (block.type === "hook_context" || block.type === "hook_additional_context") {
        return `<hook_context${block.hookName ? ` hook="${block.hookName}"` : ""}>\n${block.content}\n</hook_context>`;
      }
      if (block.type === "skill_listing") {
        return `<skill_listing count="${block.skillCount ?? "?"}">\n${block.content}\n</skill_listing>`;
      }
      if (block.type === "deferred_tools_delta") {
        return `<tools count="${block.tools.length}">\n${block.tools.join("\n")}\n</tools>`;
      }
      if (block.type === "agent_listing_delta") {
        return `<agent_listing>\n${block.content}\n</agent_listing>`;
      }
      if (block.type === "mcp_instructions_delta") {
        return `<mcp_instructions>\n${block.blocks?.join("\n\n") ?? ""}\n</mcp_instructions>`;
      }
      if (block.path && block.content !== undefined) {
        return `<file path="${block.path}">\n${block.content}\n</file>`;
      }
      return JSON.stringify(block, null, 2);
    })
    .join("\n\n");
}

export function buildFullPromptForTurn(turn, byUuid, { provider = "claude" } = {}) {
  const candidates = [...byUuid.values()].filter(
    (e) => e.type === "assistant" && e.requestId === turn.requestId
  );
  if (!candidates.length) return null;

  const firstEvent = candidates.sort((a, b) =>
    (a.timestamp ?? "").localeCompare(b.timestamp ?? "")
  )[0];

  const chain = buildFullPromptChain(firstEvent, byUuid);
  const messages = chainToMessages(chain);
  const systemEstimate = estimateSystemContext(messages, provider);

  return {
    requestId: turn.requestId,
    turn: turn.turn,
    model: turn.model,
    timestamp: turn.timestamp,
    usage: turn.usage,
    stopReason: turn.stopReason,
    systemEstimate,
    messages,
    response: turn.response,
    stats: {
      chainNodes: chain.length,
      messageCount: messages.length,
      approxChars: messages.reduce((n, m) => n + contentToPlainText(m.content).length, 0),
    },
  };
}

export function formatPromptMarkdown(fullPrompt, options = {}) {
  const { includeResponse = false } = options;
  const lines = [];
  const ln = (s = "") => lines.push(s);

  ln(`# Full LLM Prompt — Turn ${fullPrompt.turn}`);
  ln();
  ln(`- **Request ID:** \`${fullPrompt.requestId}\``);
  ln(`- **Model:** ${fullPrompt.model}`);
  ln(`- **Timestamp:** ${fullPrompt.timestamp}`);
  ln(`- **Stop reason:** ${fullPrompt.stopReason ?? "?"}`);
  ln(`- **Chain nodes:** ${fullPrompt.stats.chainNodes}`);
  ln(`- **Messages:** ${fullPrompt.stats.messageCount}`);
  ln(`- **Approx chars (messages only):** ${fullPrompt.stats.approxChars.toLocaleString()}`);
  if (fullPrompt.usage) {
    const u = fullPrompt.usage;
    ln(
      `- **Tokens:** input=${u.input_tokens}, output=${u.output_tokens}, cache_read=${u.cache_read_input_tokens}, cache_create=${u.cache_creation_input_tokens}`
    );
  }
  ln();

  ln(`## System (reconstructed — partial)`);
  ln();
  ln(`> ${fullPrompt.systemEstimate.note}`);
  ln(`> **Not in log:** ${fullPrompt.systemEstimate.missing.join(", ")}`);
  ln();
  for (const part of fullPrompt.systemEstimate.parts) {
    ln(`### ${part.section}`);
    ln();
    ln("```");
    ln(part.content);
    ln("```");
    ln();
  }

  ln(`## Messages (full cumulative conversation)`);
  ln();
  ln(`> Ordered by \`parentUuid\` graph (authoritative), not wall-clock timestamp.`);
  ln();

  for (const [idx, msg] of fullPrompt.messages.entries()) {
    const meta = [
      msg.kind ? `kind=${msg.kind}` : null,
      msg.subtype ? `subtype=${msg.subtype}` : null,
      msg.isMeta ? "meta" : null,
      msg.promptId ? `promptId=${msg.promptId}` : null,
      msg.requestId ? `requestId=${msg.requestId}` : null,
    ]
      .filter(Boolean)
      .join(", ");

    ln(`### Message ${idx + 1} — role: \`${msg.role}\`${meta ? ` (${meta})` : ""}`);
    if (msg.timestamp) ln(`_Timestamp: ${msg.timestamp}_`);
    ln();
    ln("```");
    ln(contentToPlainText(msg.content));
    ln("```");
    ln();
  }

  if (includeResponse && fullPrompt.response) {
    ln(`## Assistant response (this turn's output)`);
    ln();
    ln("```");
    ln(fullPrompt.response);
    ln("```");
    ln();
  }

  return lines.join("\n");
}

export { contentToPlainText };
