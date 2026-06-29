/* claude-analyzer session viewer — client.
   Fetches the session list and per-session view from the local server, renders a
   single scrollable transcript per agent, and lets you drill into sub-agents.
   No framework: just fetch + DOM. */

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const state = {
  sessions: [],
  sessionId: null,
  view: null, // current session payload
  agent: "main",
};

// ── helpers ───────────────────────────────────────────────────────────────────

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function shortTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d)) return "—";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function ktok(n) {
  if (!n || n < 0) return "0";
  if (n < 1000) return String(n);
  if (n < 1e6) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + "k";
  return (n / 1e6).toFixed(1) + "M";
}

/** Context size sent on a loop ≈ fresh input + cache read + cache create. */
function ctxIn(u) {
  if (!u) return 0;
  return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
}

function bytesLabel(n) {
  if (n < 1000) return n + " chars";
  if (n < 1e6) return (n / 1000).toFixed(1) + "k chars";
  return (n / 1e6).toFixed(1) + "M chars";
}

/** The argument worth showing inline for a tool call. */
function toolArg(name, input) {
  if (!input || typeof input !== "object") return "";
  const pick = (...keys) => keys.map((k) => input[k]).find((v) => typeof v === "string");
  switch (name) {
    case "Read": case "Write": case "Edit": case "NotebookEdit":
      return input.file_path ?? "";
    case "Bash":
      return input.command ?? "";
    case "Grep":
      return input.pattern ?? "";
    case "Glob":
      return input.pattern ?? "";
    case "Agent": case "Task":
      return input.description ?? input.subagent_type ?? "";
    case "WebFetch":
      return input.url ?? "";
    default:
      return pick("file_path", "path", "command", "pattern", "query", "url", "description") ?? "";
  }
}

/** Minimal, safe markdown: fenced code, inline code, paragraphs. */
function renderMarkdown(text) {
  const parts = String(text).split(/```/);
  let html = "";
  parts.forEach((chunk, i) => {
    if (i % 2 === 1) {
      // code fence — drop an optional language token on the first line
      const body = chunk.replace(/^[\w-]*\n/, "");
      html += `<pre><code>${esc(body.replace(/\n$/, ""))}</code></pre>`;
    } else {
      const withCode = esc(chunk).replace(/`([^`]+)`/g, "<code>$1</code>");
      for (const para of withCode.split(/\n{2,}/)) {
        if (para.trim()) html += `<p>${para.replace(/\n/g, "<br>")}</p>`;
      }
    }
  });
  return html;
}

function fold({ cls, tag, tagColorClass, title, extra, bodyNode, open = false }) {
  const d = el("details", `fold ${cls}`);
  if (open) d.open = true;
  const summary = el("summary");
  summary.appendChild(el("span", "chev", "›"));
  if (tag) summary.appendChild(el("span", `tag ${tagColorClass || ""}`.trim(), tag));
  if (title) {
    const t = el("span");
    t.innerHTML = title;
    summary.appendChild(t);
  }
  if (extra) summary.appendChild(el("span", "summary-extra", extra));
  d.appendChild(summary);
  const body = el("div", "fold-body");
  body.appendChild(bodyNode);
  d.appendChild(body);
  return d;
}

// ── data ──────────────────────────────────────────────────────────────────────

async function loadSessions() {
  const r = await fetch("/api/sessions");
  const data = await r.json();
  state.sessions = data.sessions;
  $("#project-name").textContent = data.project ?? data.projectDir ?? "";
  document.title = `claude-analyzer — ${data.project ?? "sessions"}`;
  renderSessionList();
}

async function openSession(sessionId) {
  state.sessionId = sessionId;
  renderSessionList();
  const r = await fetch("/api/session?id=" + encodeURIComponent(sessionId));
  const data = await r.json();
  if (data.error) {
    $("#stage").innerHTML = `<div class="empty"><p>${esc(data.error)}</p></div>`;
    return;
  }
  state.view = data;
  state.agent = "main";
  renderAgents();
  renderSession();
}

// ── rail rendering ──────────────────────────────────────────────────────────

function renderSessionList() {
  const ul = $("#session-list");
  ul.innerHTML = "";
  for (const s of state.sessions) {
    const li = el("li");
    if (s.sessionId === state.sessionId) li.classList.add("active");
    const main = el("div", "li-main");
    main.appendChild(el("span", "li-num", "#" + s.num));
    main.appendChild(el("span", "li-title", s.firstPrompt || "(no typed prompt)"));
    li.appendChild(main);
    const sub = el("div", "li-sub",
      `${shortTime(s.lastActive)} · ${s.mainLoops} loops${s.subAgents ? ` · ${s.subAgents} sub` : ""}`);
    li.appendChild(sub);
    li.onclick = () => openSession(s.sessionId);
    ul.appendChild(li);
  }
}

function renderAgents() {
  const v = state.view;
  const section = $("#agents-section");
  const ul = $("#agent-list");
  ul.innerHTML = "";
  for (const a of v.agents) {
    const li = el("li", "agent-item");
    li.dataset.id = a.id;
    if (a.id !== "main") li.classList.add("indent");
    if (a.id === state.agent) li.classList.add("active");
    const main = el("div", "li-main");
    main.appendChild(el("span", "agent-dot", a.id === "main" ? "●" : "↳"));
    main.appendChild(el("span", "li-title", a.label + (a.id === "main" ? "" : ` · ${a.description ?? a.type ?? ""}`)));
    li.appendChild(main);
    li.appendChild(el("div", "li-sub",
      `${a.loops} loops${a.spawnedAtMainTurn ? ` · main #${a.spawnedAtMainTurn}` : ""}`));
    li.onclick = () => switchAgent(a.id);
    ul.appendChild(li);
  }
  section.hidden = false;
}

function renderJump() {
  const section = $("#jump-section");
  const ul = $("#jump-list");
  ul.innerHTML = "";
  // Prompts only make sense against the main timeline.
  if (state.agent !== "main") { section.hidden = true; return; }
  const segs = state.view.segments ?? [];
  if (!segs.length) { section.hidden = true; return; }
  for (const seg of segs) {
    const li = el("li", "jump-item" + (seg.kind === "queued" ? " queued" : ""));
    const main = el("div", "li-main");
    main.appendChild(el("span", "li-num", String(seg.segment)));
    main.appendChild(el("span", "li-title", seg.content));
    li.appendChild(main);
    li.onclick = () => {
      const target = document.getElementById("seg-" + seg.segment);
      if (target) target.scrollIntoView({ block: "start" });
    };
    ul.appendChild(li);
  }
  section.hidden = false;
}

// ── topbar ────────────────────────────────────────────────────────────────────

function renderTopbar() {
  const v = state.view;
  const crumbs = $("#crumbs");
  crumbs.innerHTML =
    `<b>#${v.summary.num}</b>` +
    `<span class="sep">/</span>` +
    `<span>${esc(state.agent)}</span>` +
    `<span class="sep">·</span>` +
    `<span>${v.summary.combined} loops</span>`;

  const sp = state.spike;
  if (sp && sp.maxJumpTurn) {
    crumbs.appendChild(el("span", "sep", "·"));
    const jump = el("span", "spike-jump", `▲ spike @ loop ${sp.maxJumpTurn} (+${ktok(sp.maxJump)})`);
    jump.title = "Biggest context jump loop-over-loop — where rot sets in. Click to jump.";
    jump.onclick = () => {
      const t = document.getElementById("loop-" + sp.maxJumpTurn);
      if (t) t.scrollIntoView({ block: "center" });
    };
    crumbs.appendChild(jump);
  }

  const tabs = $("#agent-tabs");
  tabs.innerHTML = "";
  for (const a of v.agents) {
    const t = el("span", "agent-tab" + (a.id === state.agent ? " active" : ""), a.label);
    // Tooltip: tabs only show "s1"; spell out who each sub-agent is so identical
    // openings don't read as "nothing happened" when you switch.
    t.dataset.tip =
      a.id === "main"
        ? "Main agent — the top-level session you typed into"
        : `${a.description ?? a.type ?? "Sub-agent"} · ${a.loops} loop${a.loops === 1 ? "" : "s"}` +
          (a.spawnedAtMainTurn ? ` · spawned at main loop ${a.spawnedAtMainTurn}` : "");
    t.onclick = () => switchAgent(a.id);
    tabs.appendChild(t);
  }
}

function switchAgent(id) {
  state.agent = id;
  renderAgents();
  renderSession();
  $("#stage").scrollTop = 0;
}

// ── transcript rendering ──────────────────────────────────────────────────────

/** Find the loop where context grows most loop-over-loop — where rot sets in. */
function computeSpike(steps) {
  let prev = null;
  let maxJump = 0;
  let maxJumpTurn = null;
  const deltas = new Map();
  for (const st of steps) {
    const c = ctxIn(st.usage);
    const d = prev == null ? 0 : c - prev;
    deltas.set(st.turn, d);
    if (d > maxJump) {
      maxJump = d;
      maxJumpTurn = st.turn;
    }
    prev = c;
  }
  // Ignore trivial wobble; only call out a real jump.
  if (maxJump < 1500) return { maxJumpTurn: null, maxJump: 0, deltas };
  return { maxJumpTurn, maxJump, deltas };
}

function renderSession() {
  const steps = state.view.transcripts[state.agent] ?? [];
  state.spike = computeSpike(steps);

  renderTopbar();
  renderJump();

  const stage = $("#stage");
  stage.innerHTML = "";
  const wrap = el("div", "transcript");

  const segByTurn = new Map();
  if (state.agent === "main") {
    for (const seg of state.view.segments ?? []) {
      if (seg.turn != null && !segByTurn.has(seg.turn)) segByTurn.set(seg.turn, seg);
    }
  }

  if (!steps.length) {
    wrap.appendChild(el("div", "empty", "No loops recorded for this agent."));
    stage.appendChild(wrap);
    return;
  }

  for (const step of steps) {
    // A typed/queued prompt that opens this loop gets a prominent block + anchor.
    const seg = segByTurn.get(step.turn);
    if (seg) wrap.appendChild(promptBlock(seg));
    wrap.appendChild(loopCard(step));
  }
  stage.appendChild(wrap);
}

function promptBlock(seg) {
  const b = el("div", "prompt-block" + (seg.kind === "queued" ? " queued" : ""));
  b.id = "seg-" + seg.segment;
  b.appendChild(el("div", "who", seg.kind === "queued" ? "queued" : "you"));
  b.appendChild(el("div", "body", seg.content));
  return b;
}

function loopCard(step) {
  const card = el("div", "loop");
  card.id = "loop-" + step.turn;

  const head = el("div", "loop-head clickable");
  head.title = "View the full context the model saw before this loop";
  head.appendChild(el("span", "diamond", "◆"));
  head.appendChild(el("span", "n", "loop " + step.turn));
  if (step.model) head.appendChild(el("span", "meta", step.model));
  if (step.stopReason) head.appendChild(el("span", "meta", "· " + step.stopReason));

  const right = el("span", "head-right");
  const delta = state.spike?.deltas?.get(step.turn) ?? 0;
  const isSpike = state.spike?.maxJumpTurn === step.turn;
  if (isSpike) {
    card.classList.add("spike");
    right.appendChild(el("span", "spike-badge", `▲ +${ktok(delta)} spike`));
  } else if (delta >= 4000) {
    right.appendChild(el("span", "delta-chip", `+${ktok(delta)}`));
  }
  const ctx = ctxIn(step.usage);
  if (ctx) right.appendChild(el("span", "ctx", ktok(ctx) + " ctx"));
  right.appendChild(el("span", "open-ctx", "context ⛶"));
  head.appendChild(right);
  head.onclick = () => openContext(step.turn);
  card.appendChild(head);

  // Non-prompt context that arrived this loop (attachments, injected user msgs).
  for (const inp of step.inputs) {
    if (inp.role === "user" && !inp.isMeta && !inp.kind) continue; // shown as prompt block
    const label = inp.role === "attachment" ? "context" : inp.isMeta ? "meta" : "context";
    const firstLine = (inp.content || "").split("\n")[0].slice(0, 80);
    card.appendChild(el("span", "ctx-chip", `${label}: ${firstLine}`));
  }

  // Thinking.
  if (step.thinking.length) {
    const pre = el("pre", null, step.thinking.join("\n\n"));
    card.appendChild(fold({
      cls: "thinking", tag: "thinking", title: "",
      extra: bytesLabel(step.thinking.join("").length), bodyNode: pre,
    }));
  }

  // Assistant prose.
  if (step.text && step.text.trim()) {
    const t = el("div", "assistant-text");
    t.innerHTML = renderMarkdown(step.text);
    card.appendChild(t);
  }

  // Tool calls (with paired results) + sub-agent links.
  for (const tc of step.toolCalls) {
    if (tc.spawnHandle && (tc.name === "Agent" || tc.name === "Task")) {
      card.appendChild(spawnLink(tc));
    } else {
      card.appendChild(toolCard(tc));
    }
  }

  return card;
}

function spawnLink(tc) {
  const link = el("div", "spawn-link");
  link.appendChild(el("span", null, "↳ open"));
  link.appendChild(el("span", "li-num", tc.spawnHandle));
  const desc = toolArg(tc.name, tc.input);
  if (desc) link.appendChild(el("span", "desc", desc));
  link.appendChild(el("span", "arrow", "→"));
  link.onclick = () => switchAgent(tc.spawnHandle);
  return link;
}

function toolCard(tc) {
  const body = el("div");

  // Input — one-line summary in the header, full JSON inside.
  const arg = toolArg(tc.name, tc.input);
  const keys = Object.keys(tc.input || {});
  if (keys.length) {
    const pre = el("pre", "input-json", JSON.stringify(tc.input, null, 2));
    body.appendChild(el("div", "result-label", "input"));
    body.appendChild(pre);
  }

  // Result.
  if (tc.result) {
    const isErr = tc.result.isError;
    body.appendChild(el("div", "result-label" + (isErr ? " err" : ""), isErr ? "error" : "result"));
    body.appendChild(el("pre", null, tc.result.text || "(empty)"));
    if (tc.result.truncated) {
      body.appendChild(el("div", "truncated-note",
        `… truncated · full output ${bytesLabel(tc.result.fullLength)}`));
    }
  } else {
    body.appendChild(el("div", "result-label", "no result captured"));
  }

  const title = `<span class="tool-name">${esc(tc.name)}</span>` +
    (arg ? ` <span class="tool-arg">${esc(arg.length > 70 ? arg.slice(0, 70) + "…" : arg)}</span>` : "");

  let pill = "";
  if (tc.result) pill = tc.result.isError ? "error" : "ok";

  const d = fold({ cls: "tool", tag: "tool", title, bodyNode: body });
  if (pill) {
    const p = el("span", "pill " + (pill === "error" ? "err" : "ok"), pill === "error" ? "error" : "ok");
    d.querySelector("summary").appendChild(p);
  }
  return d;
}

// ── context drawer ────────────────────────────────────────────────────────────
// Clicking a loop opens the full cumulative prompt the model saw before it — the
// web analogue of `claude-analyzer context <turn> --mode full`.

const ctxState = { turn: null, mode: "full" };

function ensureDrawer() {
  let drawer = document.getElementById("drawer");
  if (drawer) return drawer;

  const backdrop = el("div", "drawer-backdrop");
  backdrop.id = "drawer-backdrop";
  backdrop.onclick = closeContext;

  drawer = el("aside");
  drawer.id = "drawer";
  drawer.innerHTML =
    `<header id="drawer-head">
       <div id="drawer-title"></div>
       <div id="drawer-modes"></div>
       <button id="drawer-close" title="Close (Esc)">✕</button>
     </header>
     <div id="drawer-meta"></div>
     <div id="drawer-body"></div>`;

  document.body.appendChild(backdrop);
  document.body.appendChild(drawer);
  drawer.querySelector("#drawer-close").onclick = closeContext;
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeContext();
  });
  return drawer;
}

function closeContext() {
  const drawer = document.getElementById("drawer");
  if (drawer) drawer.classList.remove("open");
  const backdrop = document.getElementById("drawer-backdrop");
  if (backdrop) backdrop.classList.remove("open");
  document.body.classList.remove("drawer-open");
}

async function openContext(turn, mode = ctxState.mode) {
  ctxState.turn = turn;
  ctxState.mode = mode;
  const drawer = ensureDrawer();
  drawer.classList.add("open");
  document.getElementById("drawer-backdrop").classList.add("open");
  document.body.classList.add("drawer-open");

  $("#drawer-title").innerHTML = `<span class="dt-kind">${mode === "delta" ? "delta" : "full context"}</span> · loop ${turn} · ${esc(state.agent)}`;
  $("#drawer-body").innerHTML = `<div class="drawer-loading">Loading…</div>`;
  renderDrawerModes();

  try {
    const q = new URLSearchParams({ id: state.sessionId, agent: state.agent, turn: String(turn), mode });
    const r = await fetch("/api/context?" + q.toString());
    const data = await r.json();
    if (ctxState.turn !== turn || ctxState.mode !== mode) return; // a newer click won
    renderContext(data);
  } catch (err) {
    $("#drawer-body").innerHTML = `<div class="drawer-loading">${esc(err.message)}</div>`;
  }
}

function renderDrawerModes() {
  const wrap = $("#drawer-modes");
  wrap.innerHTML = "";
  for (const m of ["full", "delta"]) {
    const b = el("span", "mode-tab" + (m === ctxState.mode ? " active" : ""), m);
    b.onclick = () => openContext(ctxState.turn, m);
    wrap.appendChild(b);
  }
}

function roleClass(msg) {
  if (msg.role === "assistant") return "r-assistant";
  if (msg.role === "system") return "r-system";
  if (msg.kind === "attachment" || msg.isMeta) return "r-context";
  return "r-user";
}

function roleLabel(msg) {
  if (msg.role === "assistant") return "assistant";
  if (msg.role === "system") return "system" + (msg.subtype ? `:${msg.subtype}` : "");
  if (msg.kind === "attachment") return "context";
  if (msg.isMeta) return "user (meta)";
  return "user";
}

function renderContext(data) {
  const body = $("#drawer-body");
  if (data.error) {
    body.innerHTML = `<div class="drawer-loading">${esc(data.error)}</div>`;
    $("#drawer-meta").innerHTML = "";
    return;
  }

  // Meta strip: model, message count, total size, and the context tokens.
  const ctx = ctxIn(data.usage);
  const bits = [];
  if (data.model) bits.push(esc(data.model));
  bits.push(`${data.messages.length} messages`);
  if (data.stats?.approxChars) bits.push(`~${bytesLabel(data.stats.approxChars)}`);
  if (ctx) bits.push(`${ktok(ctx)} ctx tokens`);
  $("#drawer-meta").innerHTML = bits.map((b) => `<span>${b}</span>`).join("<span class='dot'>·</span>");

  body.innerHTML = "";

  if (data.mode === "full" && data.system) {
    const note = el("div", "sys-note");
    note.innerHTML =
      `<div class="sys-note-title">system prompt — not in the log</div>` +
      `<div class="sys-note-body">${esc(data.system.note)}<br>Missing: ${esc((data.system.missing || []).join(", "))}</div>`;
    body.appendChild(note);
  }

  // Proportion bars show which message dominates the context (a rot lens), and
  // the single largest one is called out as the biggest contributor.
  const maxChars = Math.max(1, ...data.messages.map((m) => m.chars || 0));
  const totalChars = data.messages.reduce((a, m) => a + (m.chars || 0), 0) || 1;
  const biggestIdx = data.messages.findIndex((m) => (m.chars || 0) === maxChars);

  if (data.messages.length && maxChars > 1) {
    const big = data.messages[biggestIdx];
    const pct = Math.round((maxChars / totalChars) * 100);
    const callout = el("div", "ctx-callout");
    callout.innerHTML =
      `▲ largest contributor: <b>${esc(roleLabel(big))}</b> — ${bytesLabel(maxChars)} ` +
      `(${pct}% of this prompt)`;
    callout.onclick = () => {
      const node = body.querySelector(".ctx-msg.biggest");
      if (node) node.scrollIntoView({ block: "center" });
    };
    body.appendChild(callout);
  }

  data.messages.forEach((msg, i) => {
    const block = el("div", "ctx-msg " + roleClass(msg) + (i === biggestIdx ? " biggest" : ""));
    const head = el("div", "ctx-msg-head");
    head.appendChild(el("span", "ctx-role", roleLabel(msg)));
    if (i === biggestIdx) head.appendChild(el("span", "biggest-tag", "largest"));
    const metaParts = [];
    if (msg.promptId) metaParts.push("typed");
    if (msg.requestId) metaParts.push(msg.requestId.slice(0, 14));
    if (metaParts.length) head.appendChild(el("span", "ctx-msg-meta", metaParts.join(" · ")));
    head.appendChild(el("span", "ctx-chars", bytesLabel(msg.chars || 0)));
    block.appendChild(head);

    const bar = el("div", "ctx-bar");
    const fill = el("div", "ctx-bar-fill");
    fill.style.width = Math.max(2, Math.round(((msg.chars || 0) / maxChars) * 100)) + "%";
    bar.appendChild(fill);
    block.appendChild(bar);

    block.appendChild(el("pre", "ctx-pre", msg.text || "(empty)"));
    body.appendChild(block);
  });

  // The model's actual output for this loop, closing the loop in → out.
  if (data.response && data.response.trim()) {
    const out = el("div", "ctx-msg r-assistant out");
    const head = el("div", "ctx-msg-head");
    head.appendChild(el("span", "ctx-role", "→ response (this loop's output)"));
    head.appendChild(el("span", "ctx-chars", bytesLabel(data.response.length)));
    out.appendChild(head);
    out.appendChild(el("pre", "ctx-pre", data.response));
    body.appendChild(out);
  }

  body.scrollTop = 0;
}

// ── boot ────────────────────────────────────────────────────────────────────

loadSessions().catch((err) => {
  $("#stage").innerHTML = `<div class="empty"><p>Failed to load: ${esc(err.message)}</p></div>`;
});
