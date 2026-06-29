/**
 * Loop counting: how many LLM calls (one requestId = one loop) the main agent
 * and each sub-agent made, segmented by user message / queued notification.
 *
 * Extracted verbatim (behavior-preserving) from claude-session-analyzer.mjs.
 * Operates on a session object from session-loader's loadSession().
 */

export function segmentMainLoops(session) {
  const boundaries = [
    ...session.userPrompts.map((p) => ({ ...p, kind: "typed" })),
    ...session.queued.map((q) => ({ ...q, kind: "queued", promptId: null })),
  ].sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const turns = session.main.turns;
  if (!boundaries.length) {
    return [
      {
        segment: 1,
        kind: "start",
        timestamp: turns[0]?.timestamp ?? null,
        promptId: null,
        trigger: turns.length ? "(session start)" : "(no LLM calls)",
        loops: turns.length,
        turnRange: turns.length ? [1, turns.length] : null,
      },
    ];
  }

  return boundaries.map((b, i) => {
    const start = b.timestamp;
    const end = boundaries[i + 1]?.timestamp ?? "9999";
    const segTurns = turns.filter((t) => start <= t.timestamp && t.timestamp < end);
    return {
      segment: i + 1,
      kind: b.kind,
      timestamp: b.timestamp,
      promptId: b.promptId ?? null,
      trigger: b.content,
      loops: segTurns.length,
      turnRange: segTurns.length
        ? [segTurns[0].turn, segTurns[segTurns.length - 1].turn]
        : null,
    };
  });
}

export function buildLoopReport(session) {
  const subTotal = session.subagents.reduce((n, s) => n + s.index.turns.length, 0);
  const mainLoops = session.main.turns.length;

  return {
    sessionId: session.sessionId,
    main: {
      loops: mainLoops,
      segments: segmentMainLoops(session),
    },
    subagents: session.subagents.map((s) => ({
      agentId: s.agentId,
      description: s.meta.description ?? s.meta.agentType,
      loops: s.index.turns.length,
      spawnedAtMainTurn: session.spawns.find((sp) => sp.linkedAgent?.agentId === s.agentId)
        ?.turn ?? null,
    })),
    spawns: session.spawns.length,
    totals: {
      main: mainLoops,
      subagents: subTotal,
      combined: mainLoops + subTotal,
    },
  };
}
