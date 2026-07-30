/* agent-analyzer session viewer — client.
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
  // Which agent's logs we're viewing ("claude" | "codex") and what its format
  // supports — set from /api/sessions, used to adapt labels and hide sections.
  provider: "claude",
  providerLabel: "Claude Code",
  capabilities: { subagents: true, reasoning: "full", exactSystemPrompt: false },
  view: null, // current session payload
  agent: "main",
  groups: null, // prompt-rooted grouping of the main timeline
  spike: null,
  cursor: null, // { agent, turn } — the shared "you are here" loop
  filter: { facets: new Set(), tool: null, search: "" },
};

const BIG_CTX = 100000; // "ctx ≥ 100k" facet threshold

function resetFilter() {
  state.filter = { facets: new Set(), tool: null, search: "" };
}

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
  state.provider = data.provider ?? "claude";
  state.providerLabel = data.providerLabel ?? "Claude Code";
  if (data.capabilities) state.capabilities = data.capabilities;

  $("#project-name").textContent = data.project ?? data.projectDir ?? "";
  const badge = $("#provider-badge");
  // Only badge the non-default provider, so the Claude view stays uncluttered.
  badge.hidden = state.provider === "claude";
  badge.textContent = state.providerLabel;
  badge.title = `Reading ${state.providerLabel} sessions`;
  document.title = `${state.providerLabel} — ${data.project ?? "sessions"}`;
  renderSessionList();
}

/** Codex encrypts its raw reasoning; what we can show are its summaries. */
function reasoningLabel() {
  return state.capabilities.reasoning === "summary" ? "reasoning summary" : "thinking";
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
  state.cursor = null;
  resetFilter();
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
    // Codex never has sub-agents; show the model it ran there instead.
    const tail = s.subAgents ? ` · ${s.subAgents} sub` : s.model ? ` · ${s.model}` : "";
    const sub = el("div", "li-sub", `${shortTime(s.lastActive)} · ${s.mainLoops} loops${tail}`);
    li.appendChild(sub);
    li.onclick = () => openSession(s.sessionId);
    ul.appendChild(li);
  }
}

/** The separate "Agents" rail list is now folded into the prompt Outline and the
 *  topbar tabs, so there's a single place to see the agent tree. */
function renderAgents() {
  $("#agents-section").hidden = true;
}

/** Look up an agent's metadata by handle ("main", "s1", …). */
function agentByHandle(id) {
  return (state.view.agents || []).find((a) => a.id === id) || null;
}

/**
 * Partition the main timeline into prompt-rooted groups: each user prompt (typed
 * or queued) heads the run of loops it triggered. This is the top of the tree the
 * UI renders — "what did the agent do in response to this message".
 */
function buildGroups() {
  const steps = state.view.transcripts.main ?? [];
  const segs = (state.view.segments ?? [])
    .filter((s) => s.turn != null)
    .sort((a, b) => a.turn - b.turn);
  const segForTurn = (turn) => {
    let found = null;
    for (const s of segs) {
      if (s.turn <= turn) found = s;
      else break;
    }
    return found;
  };
  const groups = [];
  let cur = null;
  for (const st of steps) {
    const seg = segForTurn(st.turn);
    const key = seg ? "seg-" + seg.segment : "__pre__";
    if (!cur || cur.key !== key) {
      cur = { key, seg, steps: [], spawns: [] };
      groups.push(cur);
    }
    cur.steps.push(st);
    for (const tc of st.toolCalls || []) {
      if (tc.spawnHandle && (tc.name === "Agent" || tc.name === "Task")) cur.spawns.push(tc.spawnHandle);
    }
  }
  return groups;
}

// ── rail outline (the prompt tree) ────────────────────────────────────────────

function renderOutline() {
  const section = $("#jump-section");
  const ul = $("#jump-list");
  const title = section.querySelector(".rail-title");
  if (title) title.textContent = "Outline";
  ul.innerHTML = "";

  const segs = state.view.segments ?? [];
  if (!segs.length) { section.hidden = true; return; }

  const groups = state.groups || buildGroups();
  const spawnsBySeg = new Map();
  for (const g of groups) if (g.seg) spawnsBySeg.set(g.seg.segment, g.spawns);

  for (const seg of segs) {
    const li = el("li", "jump-item outline-prompt" + (seg.kind === "queued" ? " queued" : ""));
    li.dataset.seg = seg.segment;
    const main = el("div", "li-main");
    main.appendChild(el("span", "li-num", String(seg.segment)));
    main.appendChild(el("span", "li-title", seg.content));
    li.appendChild(main);
    li.onclick = () => jumpToTurn(seg.segment);
    ul.appendChild(li);

    for (const h of spawnsBySeg.get(seg.segment) || []) {
      const a = agentByHandle(h);
      const sli = el("li", "jump-item outline-sub");
      const m = el("div", "li-main");
      m.appendChild(el("span", "agent-dot", "↳"));
      m.appendChild(el("span", "li-num", h));
      m.appendChild(el("span", "li-title", a?.description || a?.type || "sub-agent"));
      sli.appendChild(m);
      sli.onclick = () => switchAgent(h);
      ul.appendChild(sli);
    }
  }
  section.hidden = false;
}

function jumpToTurn(segment) {
  if (state.agent !== "main") switchAgent("main");
  requestAnimationFrame(() => {
    const target = document.getElementById("turn-" + segment);
    if (!target) return;
    target.querySelector("details.turn-fold")?.setAttribute("open", "");
    target.scrollIntoView({ block: "start" });
  });
}

// ── scroll-spy: keep the outline in sync with what's on screen ─────────────────

let spyHandler = null;
function setupScrollSpy() {
  const stage = $("#stage");
  if (spyHandler) stage.removeEventListener("scroll", spyHandler);
  const items = [...document.querySelectorAll(".outline-prompt")];
  const sections = items.map((li) => document.getElementById("turn-" + li.dataset.seg));
  spyHandler = () => {
    const stageTop = stage.getBoundingClientRect().top;
    let active = 0;
    sections.forEach((s, i) => {
      if (s && s.getBoundingClientRect().top - stageTop <= 96) active = i;
    });
    items.forEach((li, i) => li.classList.toggle("active", i === active));
  };
  stage.addEventListener("scroll", spyHandler, { passive: true });
  spyHandler();
}

// ── topbar ────────────────────────────────────────────────────────────────────

function loopDomId(agentId, turn) {
  return "loop-" + (agentId === "main" ? "" : agentId + "-") + turn;
}

function renderTopbar() {
  const v = state.view;
  const crumbs = $("#crumbs");
  crumbs.innerHTML = "";
  const add = (html) => {
    const s = el("span");
    s.innerHTML = html;
    crumbs.appendChild(s);
  };

  add(`<b>#${v.summary.num}</b>`);
  crumbs.appendChild(el("span", "sep", "/"));
  if (state.agent === "main") {
    add(`main <span class="crumb-dim">· ${v.summary.mainLoops} loops</span>`);
  } else {
    const a = agentByHandle(state.agent);
    const back = el("span", "crumb-link", "main");
    back.onclick = () => switchAgent("main");
    crumbs.appendChild(back);
    crumbs.appendChild(el("span", "sep", "›"));
    add(`${esc(state.agent)} <span class="crumb-dim">· ${a?.loops ?? "?"} loops</span>`);
  }

  const sp = state.spike;
  if (sp && sp.maxJumpTurn) {
    crumbs.appendChild(el("span", "sep", "·"));
    const jump = el("span", "spike-jump", `▲ spike @ loop ${sp.maxJumpTurn} (+${ktok(sp.maxJump)})`);
    jump.title = "Biggest context jump loop-over-loop — where rot sets in. Click to jump.";
    jump.onclick = () => {
      const t = document.getElementById(loopDomId(state.agent, sp.maxJumpTurn));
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
  state.cursor = null;
  resetFilter();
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

// ── session HUD: vitals + map + filters (the overview + filter layers) ─────────

/** What kind of loop this is, for map colour and the error/spawn facets. */
function loopKind(step) {
  let hasErr = false, hasSpawn = false, hasTool = false;
  for (const tc of step.toolCalls || []) {
    hasTool = true;
    if (tc.result?.isError) hasErr = true;
    if (tc.spawnHandle && (tc.name === "Agent" || tc.name === "Task")) hasSpawn = true;
  }
  if (hasErr) return "err";
  if (hasSpawn) return "spawn";
  if (hasTool) return "tool";
  return "think"; // reasoning / prose only
}

/** One-line summary of a loop, for the map cell's hover tooltip. */
function loopSummary(step) {
  const tc = (step.toolCalls || [])[0];
  if (tc) {
    const a = toolArg(tc.name, tc.input);
    return `loop ${step.turn} · ${tc.name}${a ? " " + a.slice(0, 44) : ""}${tc.result?.isError ? " · error" : ""}`;
  }
  const t = (step.text || "").trim().split("\n")[0].slice(0, 54);
  return `loop ${step.turn}${t ? " · " + t : ""}`;
}

/** Lower-cased searchable text for a loop (thinking + prose + tool i/o), cached. */
function loopHaystack(step) {
  if (step._hay != null) return step._hay;
  let s = (step.thinking || []).join(" ") + " " + (step.text || "");
  for (const tc of step.toolCalls || []) {
    s += " " + tc.name + " " + JSON.stringify(tc.input || {}) + " " + (tc.result?.text || "");
  }
  step._hay = s.toLowerCase();
  return step._hay;
}

function filterActive() {
  const f = state.filter;
  return f.facets.size > 0 || !!f.tool || f.search.trim().length > 0;
}

/** Does a loop pass the current facets (OR) · tool · search (all AND'd)? */
function loopMatches(step) {
  const f = state.filter;
  if (f.facets.size) {
    const k = loopKind(step);
    let hit = false;
    if (f.facets.has("err") && k === "err") hit = true;
    if (f.facets.has("spawn") && k === "spawn") hit = true;
    if (f.facets.has("spike") && state.spike?.maxJumpTurn === step.turn) hit = true;
    if (f.facets.has("bigctx") && ctxIn(step.usage) >= BIG_CTX) hit = true;
    if (!hit) return false;
  }
  if (f.tool && !(step.toolCalls || []).some((tc) => tc.name === f.tool)) return false;
  if (f.search.trim() && !loopHaystack(step).includes(f.search.trim().toLowerCase())) return false;
  return true;
}

/** Aggregate vitals + facet counts for the current agent's timeline. */
function computeVitals(steps) {
  const v = { loops: steps.length, tools: 0, errors: 0, spawns: 0, peakCtx: 0, byTool: new Map() };
  for (const s of steps) {
    v.peakCtx = Math.max(v.peakCtx, ctxIn(s.usage));
    for (const tc of s.toolCalls || []) {
      v.tools++;
      v.byTool.set(tc.name, (v.byTool.get(tc.name) || 0) + 1);
      if (tc.result?.isError) v.errors++;
      if (tc.spawnHandle && (tc.name === "Agent" || tc.name === "Task")) v.spawns++;
    }
  }
  v.bigctx = steps.filter((s) => ctxIn(s.usage) >= BIG_CTX).length;
  v.spikes = state.spike?.maxJumpTurn ? 1 : 0;
  return v;
}

/** Build the whole HUD for the current agent. */
function renderHud(steps) {
  const hud = $("#hud");
  hud.hidden = false;
  hud.innerHTML = "";
  const v = computeVitals(steps);

  // Vitals: the "grasp it before scrolling" line.
  const vitals = el("div", "vitals");
  const stat = (label, val, cls) => {
    const s = el("span", "stat" + (cls ? " " + cls : ""));
    s.appendChild(el("b", null, String(val)));
    s.appendChild(el("span", "stat-l", label));
    return s;
  };
  vitals.appendChild(stat("loops", v.loops));
  vitals.appendChild(stat("peak ctx", ktok(v.peakCtx)));
  vitals.appendChild(stat("tool calls", v.tools));
  if (v.errors) vitals.appendChild(stat(v.errors === 1 ? "error" : "errors", v.errors, "bad"));
  if (v.spawns) vitals.appendChild(stat(v.spawns === 1 ? "sub-agent" : "sub-agents", v.spawns, "sub"));
  hud.appendChild(vitals);

  // The map: the star — one cell per loop, height = ctx, colour = kind.
  hud.appendChild(buildMap(steps));

  // Filters: facet chips + tool chips + search.
  hud.appendChild(buildFilters(v));
}

/** The session map: a per-loop strip, grouped by prompt, that is both overview
 *  and navigation. Height encodes context size; colour encodes what happened. */
function buildMap(steps) {
  const maxCtx = Math.max(1, ...steps.map((s) => ctxIn(s.usage)));
  const scroll = el("div", "map-scroll");
  const strip = el("div", "map-strip");

  // For main, insert a divider at each new prompt boundary.
  const boundary = new Set();
  if (state.agent === "main" && state.groups) {
    for (const g of state.groups) if (g.seg) boundary.add(g.steps[0]?.turn);
  }

  let first = true;
  for (const s of steps) {
    if (boundary.has(s.turn) && !first) strip.appendChild(el("div", "mcell div"));
    first = false;
    const kind = loopKind(s);
    const isSpike = state.spike?.maxJumpTurn === s.turn;
    const cell = el("div", "mcell k-" + kind + (isSpike ? " spike" : ""));
    cell.dataset.turn = s.turn;
    cell.style.height = 6 + Math.round((ctxIn(s.usage) / maxCtx) * 42) + "px";
    cell.title = loopSummary(s) + " · " + ktok(ctxIn(s.usage)) + " ctx";
    cell.onclick = () => setCursor(state.agent, s.turn);
    strip.appendChild(cell);
  }
  scroll.appendChild(strip);
  return scroll;
}

function buildFilters(v) {
  const bar = el("div", "filterbar");
  const f = state.filter;

  const chip = (key, label, count, cls) => {
    const c = el("span", "fchip" + (cls ? " " + cls : "") + (f.facets.has(key) ? " on" : ""));
    c.dataset.facet = key;
    c.appendChild(el("span", null, label));
    if (count != null) c.appendChild(el("span", "fct", String(count)));
    c.onclick = () => {
      if (f.facets.has(key)) f.facets.delete(key);
      else f.facets.add(key);
      applyFilter();
    };
    return c;
  };

  const all = el("span", "fchip all" + (filterActive() ? "" : " on"));
  all.appendChild(el("span", null, "All"));
  all.appendChild(el("span", "fct", String(v.loops)));
  all.onclick = () => { resetFilter(); renderSession(); };
  bar.appendChild(all);

  if (v.errors) bar.appendChild(chip("err", "Errors", v.errors, "err"));
  if (v.spawns) bar.appendChild(chip("spawn", "Spawns", v.spawns, "sub"));
  if (v.spikes) bar.appendChild(chip("spike", "Spike", v.spikes, "spike"));
  if (v.bigctx) bar.appendChild(chip("bigctx", "ctx ≥ " + ktok(BIG_CTX), v.bigctx));

  // Top tools as single-select chips.
  const tools = [...v.byTool.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  for (const [name, n] of tools) {
    const c = el("span", "fchip tool" + (f.tool === name ? " on" : ""));
    c.dataset.tool = name;
    c.appendChild(el("span", null, name));
    c.appendChild(el("span", "fct", String(n)));
    c.onclick = () => { f.tool = f.tool === name ? null : name; applyFilter(); };
    bar.appendChild(c);
  }

  const search = el("input", "fsearch");
  search.type = "search";
  search.placeholder = `⌕ search ${reasoningLabel()} · prose · tool i/o…`;
  search.value = f.search;
  search.oninput = () => { f.search = search.value; applyFilter(); };
  bar.appendChild(search);

  const count = el("span", "fcount");
  count.id = "filter-count";
  bar.appendChild(count);

  return bar;
}

/** Apply the active filter to the transcript + map: hide non-matching loops,
 *  hide empty turns, dim the map, and report how many loops are showing. */
function applyFilter() {
  const agent = state.agent;
  const steps = state.view?.transcripts?.[agent] ?? [];
  const active = filterActive();
  let shown = 0;

  for (const s of steps) {
    const node = document.getElementById(loopDomId(agent, s.turn));
    if (!node) continue;
    const ok = !active || loopMatches(s);
    node.classList.toggle("filtered-out", !ok);
    if (ok) shown++;
  }

  if (agent === "main" && state.groups) {
    for (const g of state.groups) {
      const any = g.steps.some((s) => !active || loopMatches(s));
      const sec = document.getElementById(g.seg ? "turn-" + g.seg.segment : "turn-pre");
      if (!sec) continue;
      sec.classList.toggle("filtered-out", active && !any);
      if (active && any) sec.querySelector("details.turn-fold")?.setAttribute("open", "");
    }
  }

  // Dim non-matching map cells.
  document.querySelectorAll("#hud .mcell").forEach((cell) => {
    if (!cell.dataset.turn) return;
    const s = steps.find((x) => x.turn === Number(cell.dataset.turn));
    cell.classList.toggle("dim", active && s && !loopMatches(s));
  });

  updateMapCursor();
  syncFilterChips();
  const info = $("#filter-count");
  if (info) info.textContent = active ? `showing ${shown} of ${steps.length}` : "";
}

/** Refresh chip active states in place (applyFilter doesn't rebuild the bar, so
 *  chips wouldn't otherwise reflect a toggle — and search would lose focus). */
function syncFilterChips() {
  const f = state.filter;
  const all = document.querySelector("#hud .fchip.all");
  if (all) all.classList.toggle("on", !filterActive());
  document.querySelectorAll("#hud .fchip[data-facet]").forEach((c) => {
    c.classList.toggle("on", f.facets.has(c.dataset.facet));
  });
  document.querySelectorAll("#hud .fchip[data-tool]").forEach((c) => {
    c.classList.toggle("on", f.tool === c.dataset.tool);
  });
}

/** Keep the map's highlighted cell in sync with the shared loop cursor. */
function updateMapCursor() {
  document.querySelectorAll("#hud .mcell.cur").forEach((c) => c.classList.remove("cur"));
  if (state.cursor && state.cursor.agent === state.agent) {
    const cell = document.querySelector(`#hud .mcell[data-turn="${state.cursor.turn}"]`);
    if (cell) cell.classList.add("cur");
  }
}

function renderSession() {
  const agent = state.agent;
  const steps = state.view.transcripts[agent] ?? [];
  state.spike = computeSpike(steps);

  renderTopbar();
  if (agent === "main") state.groups = buildGroups();
  renderOutline();

  const stage = $("#stage");
  stage.innerHTML = "";
  const wrap = el("div", "transcript");

  if (!steps.length) {
    $("#hud").hidden = true;
    wrap.appendChild(el("div", "empty", "No loops recorded for this agent."));
    stage.appendChild(wrap);
    return;
  }

  if (agent === "main") {
    // Prompt-rooted tree: each user message heads the loops it triggered.
    for (const g of state.groups) wrap.appendChild(turnSection(g));
  } else {
    // Focus mode: one sub-agent's timeline, with a link back to where it spawned.
    wrap.appendChild(focusHeader(agent));
    const spine = el("div", "loop-spine");
    for (const step of steps) {
      spine.appendChild(loopCard(step, { agentId: agent, deltas: state.spike.deltas, spikeTurn: state.spike.maxJumpTurn }));
    }
    wrap.appendChild(spine);
  }
  stage.appendChild(wrap);
  renderHud(steps);
  applyFilter();
  setupScrollSpy();
}

/** One collapsible "turn": a user prompt + the linked run of loops it triggered. */
function turnSection(g) {
  const sec = el("section", "turn");
  sec.id = g.seg ? "turn-" + g.seg.segment : "turn-pre";

  const details = el("details", "turn-fold");
  // Collapsed by default: a session opens as a scannable list of prompts; expand
  // a turn (or jump/step into it) to reveal its loops. Jumps auto-open the target.
  details.open = false;

  const summary = el("summary", "turn-head" + (g.seg?.kind === "queued" ? " queued" : ""));
  summary.appendChild(el("span", "twist", "▾"));
  summary.appendChild(el("span", "turn-who", g.seg ? (g.seg.kind === "queued" ? "queued" : "you") : "session start"));
  const preview = g.seg ? g.seg.content : "loops before the first typed prompt";
  summary.appendChild(el("span", "turn-prompt", preview));
  summary.appendChild(turnStats(g));
  details.appendChild(summary);

  const body = el("div", "turn-body");
  if (g.seg) body.appendChild(el("div", "turn-prompt-full", g.seg.content));
  const spine = el("div", "loop-spine");
  for (const step of g.steps) {
    spine.appendChild(loopCard(step, { agentId: "main", deltas: state.spike.deltas, spikeTurn: state.spike.maxJumpTurn }));
  }
  body.appendChild(spine);
  details.appendChild(body);

  sec.appendChild(details);
  return sec;
}

/** At-a-glance summary of one turn: loop range, tool/spawn/error counts. */
function turnStats(g) {
  const wrap = el("span", "turn-stats");
  const first = g.steps[0]?.turn;
  const last = g.steps.at(-1)?.turn;
  wrap.appendChild(el("span", "ts-loops", first === last ? `loop ${first}` : `loops ${first}–${last}`));
  let tools = 0;
  let errors = 0;
  for (const s of g.steps) for (const tc of s.toolCalls || []) { tools++; if (tc.result?.isError) errors++; }
  if (tools) wrap.appendChild(el("span", "ts-chip", `${tools} tool${tools === 1 ? "" : "s"}`));
  if (g.spawns.length) wrap.appendChild(el("span", "ts-chip sub", `${g.spawns.length} sub-agent${g.spawns.length === 1 ? "" : "s"}`));
  if (errors) wrap.appendChild(el("span", "ts-chip err", `${errors} error${errors === 1 ? "" : "s"}`));
  return wrap;
}

/** Header shown when a single sub-agent is opened full-screen (via tab/outline). */
function focusHeader(id) {
  const a = agentByHandle(id);
  const bar = el("div", "focus-bar");
  const back = el("span", "focus-back");
  back.textContent = a?.spawnedAtMainTurn ? `← back to main · loop ${a.spawnedAtMainTurn}` : "← back to main";
  back.onclick = () => {
    const at = a?.spawnedAtMainTurn;
    switchAgent("main");
    if (at) requestAnimationFrame(() => document.getElementById(loopDomId("main", at))?.scrollIntoView({ block: "center" }));
  };
  bar.appendChild(back);
  const label = el("span", "focus-label");
  label.innerHTML = `<b>${esc(id)}</b> <span class="crumb-dim">${esc(a?.description || a?.type || "sub-agent")}</span>`;
  bar.appendChild(label);
  return bar;
}

function loopCard(step, opts = {}) {
  const agentId = opts.agentId || "main";
  const deltas = opts.deltas;
  const spikeTurn = opts.spikeTurn;

  const card = el("div", "loop");
  card.id = loopDomId(agentId, step.turn);
  card.dataset.turn = step.turn;

  const head = el("div", "loop-head clickable");
  head.title = "View the full context the model saw before this loop";
  head.appendChild(el("span", "diamond", "◆"));
  head.appendChild(el("span", "n", "loop " + step.turn));
  if (step.model) head.appendChild(el("span", "meta", step.model));
  if (step.stopReason) head.appendChild(el("span", "meta", "· " + step.stopReason));

  const right = el("span", "head-right");
  const delta = deltas?.get(step.turn) ?? 0;
  const isSpike = spikeTurn != null && spikeTurn === step.turn;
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
  head.onclick = () => {
    setCursor(agentId, step.turn, { scroll: false });
    openContext(step.turn, ctxState.mode, agentId);
  };
  card.appendChild(head);

  const bodyWrap = el("div", "loop-content");

  // Non-prompt context that arrived this loop (attachments, injected user msgs).
  for (const inp of step.inputs) {
    if (inp.role === "user" && !inp.isMeta && !inp.kind) continue; // shown as the turn prompt
    const label = inp.role === "attachment" ? "context" : inp.isMeta ? "meta" : "context";
    const firstLine = (inp.content || "").split("\n")[0].slice(0, 80);
    bodyWrap.appendChild(el("span", "ctx-chip", `${label}: ${firstLine}`));
  }

  // Thinking.
  if (step.thinking.length) {
    const pre = el("pre", null, step.thinking.join("\n\n"));
    bodyWrap.appendChild(fold({
      cls: "thinking", tag: reasoningLabel(), title: "",
      extra: bytesLabel(step.thinking.join("").length), bodyNode: pre,
    }));
  }

  // Assistant prose.
  if (step.text && step.text.trim()) {
    const t = el("div", "assistant-text");
    t.innerHTML = renderMarkdown(step.text);
    bodyWrap.appendChild(t);
  }

  // Tool calls (with paired results); sub-agent spawns nest inline (zoom in).
  for (const tc of step.toolCalls) {
    if (tc.spawnHandle && (tc.name === "Agent" || tc.name === "Task")) {
      bodyWrap.appendChild(subAgentBranch(tc));
    } else {
      bodyWrap.appendChild(toolCard(tc));
    }
  }

  card.appendChild(bodyWrap);
  return card;
}

/**
 * A sub-agent spawned by this loop, rendered as an inline branch you can expand
 * in place ("zoom in") — its loops appear nested, keeping the parent context on
 * screen. "focus" still opens it full-screen for a distraction-free read.
 */
function subAgentBranch(tc) {
  const handle = tc.spawnHandle;
  const a = agentByHandle(handle);
  const steps = state.view.transcripts[handle] ?? [];

  const details = el("details", "subagent");
  const summary = el("summary", "subagent-head");
  summary.appendChild(el("span", "chev", "›"));
  summary.appendChild(el("span", "sa-branch", "↳"));
  summary.appendChild(el("span", "li-num", handle));
  const desc = toolArg(tc.name, tc.input) || a?.description || "";
  if (desc) summary.appendChild(el("span", "sa-desc", desc));
  summary.appendChild(el("span", "sa-meta", `${steps.length} loop${steps.length === 1 ? "" : "s"}`));
  const focus = el("span", "sa-focus", "focus ⤢");
  focus.title = "Open this sub-agent full-screen";
  focus.onclick = (e) => { e.preventDefault(); e.stopPropagation(); switchAgent(handle); };
  summary.appendChild(focus);
  details.appendChild(summary);

  const body = el("div", "subagent-body");
  details.appendChild(body);

  // Render the sub-agent's loops lazily, the first time it's expanded.
  details.dataset.loaded = "0";
  details.addEventListener("toggle", () => {
    if (!details.open || details.dataset.loaded === "1") return;
    const spike = computeSpike(steps);
    const spine = el("div", "loop-spine");
    for (const s of steps) {
      spine.appendChild(loopCard(s, { agentId: handle, deltas: spike.deltas, spikeTurn: spike.maxJumpTurn }));
    }
    if (!steps.length) spine.appendChild(el("div", "sa-empty", "No loops recorded for this sub-agent."));
    body.appendChild(spine);
    details.dataset.loaded = "1";
  });

  return details;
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
// web analogue of `agent-analyzer context <turn> --mode full`.

const ctxState = { turn: null, mode: "full", agent: "main" };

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
       <div id="drawer-nav">
         <button id="ctx-prev" title="Previous loop (←)">‹</button>
         <div id="drawer-title"></div>
         <button id="ctx-next" title="Next loop (→)">›</button>
       </div>
       <div id="drawer-modes"></div>
       <button id="ctx-goto" title="Show this loop in the transcript">⤴ transcript</button>
       <button id="drawer-close" title="Close (Esc)">✕</button>
     </header>
     <div id="drawer-meta"></div>
     <div id="drawer-body"></div>`;

  document.body.appendChild(backdrop);
  document.body.appendChild(drawer);
  drawer.querySelector("#drawer-close").onclick = closeContext;
  drawer.querySelector("#ctx-prev").onclick = () => stepContext(-1);
  drawer.querySelector("#ctx-next").onclick = () => stepContext(1);
  drawer.querySelector("#ctx-goto").onclick = () => {
    const { turn, agent } = ctxState;
    closeContext();
    if (agent !== state.agent) switchAgent(agent);
    requestAnimationFrame(() => setCursor(agent, turn));
  };
  return drawer;
}

/** Ordered loop numbers for one agent's timeline. */
function agentTurns(agent) {
  return (state.view?.transcripts?.[agent] ?? []).map((s) => s.turn);
}

function drawerIsOpen() {
  return document.getElementById("drawer")?.classList.contains("open") === true;
}

/** Step the open drawer to the adjacent loop (keeping mode + agent). */
function stepContext(dir) {
  const turns = agentTurns(ctxState.agent);
  const next = turns[turns.indexOf(ctxState.turn) + dir];
  if (next == null) return;
  setCursor(ctxState.agent, next, { scroll: false });
  openContext(next, ctxState.mode, ctxState.agent);
}

/** Enable/disable the drawer's prev/next controls at the timeline ends. */
function renderDrawerNav() {
  const prev = document.getElementById("ctx-prev");
  const next = document.getElementById("ctx-next");
  if (!prev || !next) return;
  const turns = agentTurns(ctxState.agent);
  const i = turns.indexOf(ctxState.turn);
  prev.disabled = i <= 0;
  next.disabled = i < 0 || i >= turns.length - 1;
}

// ── the shared loop cursor ────────────────────────────────────────────────────

/** Move the cursor to a specific loop: highlight it, open its turn, reveal it. */
function setCursor(agent, turn, { scroll = true } = {}) {
  document.querySelectorAll(".loop.current").forEach((n) => n.classList.remove("current"));
  state.cursor = { agent, turn };
  if (agent === "main" && state.groups) {
    const g = state.groups.find((grp) => grp.steps.some((s) => s.turn === turn));
    if (g) {
      const secId = g.seg ? "turn-" + g.seg.segment : "turn-pre";
      document.getElementById(secId)?.querySelector("details.turn-fold")?.setAttribute("open", "");
    }
  }
  const node = document.getElementById(loopDomId(agent, turn));
  if (node) {
    node.classList.add("current");
    if (scroll) node.scrollIntoView({ block: "center" });
  }
  updateMapCursor();
}

/**
 * Keyboard model, deliberately minimal to avoid clashing with browser/Vim-style
 * extensions: only the ← / → arrows step the open context drawer, and Esc closes
 * it. Everything else is click-driven (loop headers, the ‹ › buttons, the outline).
 */
function setupKeys() {
  document.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const tag = (e.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") return;
    if (!drawerIsOpen()) return; // never intercept keys while just reading the transcript

    if (e.key === "Escape") { closeContext(); return; }
    if (e.key === "ArrowLeft") { e.preventDefault(); stepContext(-1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); stepContext(1); }
  });
}

function closeContext() {
  const drawer = document.getElementById("drawer");
  if (drawer) drawer.classList.remove("open");
  const backdrop = document.getElementById("drawer-backdrop");
  if (backdrop) backdrop.classList.remove("open");
  document.body.classList.remove("drawer-open");
  // Return focus to the page so keyboard loop-stepping resumes immediately.
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
}

async function openContext(turn, mode = ctxState.mode, agent = state.agent) {
  ctxState.turn = turn;
  ctxState.mode = mode;
  ctxState.agent = agent;
  const drawer = ensureDrawer();
  drawer.classList.add("open");
  document.getElementById("drawer-backdrop").classList.add("open");
  document.body.classList.add("drawer-open");

  $("#drawer-title").innerHTML = `<span class="dt-kind">${mode === "delta" ? "delta" : "full context"}</span> · loop ${turn} · ${esc(agent)}`;
  $("#drawer-body").innerHTML = `<div class="drawer-loading">Loading…</div>`;
  renderDrawerModes();
  renderDrawerNav();

  try {
    const q = new URLSearchParams({ id: state.sessionId, agent, turn: String(turn), mode });
    const r = await fetch("/api/context?" + q.toString());
    const data = await r.json();
    if (ctxState.turn !== turn || ctxState.mode !== mode || ctxState.agent !== agent) return; // a newer click won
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
    b.onclick = () => openContext(ctxState.turn, m, ctxState.agent);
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

setupKeys();
loadSessions().catch((err) => {
  $("#stage").innerHTML = `<div class="empty"><p>Failed to load: ${esc(err.message)}</p></div>`;
});
