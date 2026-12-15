// Turn each agent's JSON event stream into short human lines (for herdr panes) and
// into one comparable usage record (for the run summary). Unknown events are ignored,
// never fatal: agent CLIs change their event shapes between releases.

const clip = (s, n = 160) => {
  const one = String(s ?? "").replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export function formatEvent(agent, e) {
  if (agent === "claude") {
    if (e.type === "system" && e.subtype === "init") return `· session ${e.model ?? ""}`.trim();
    if (e.type === "assistant") {
      return (e.message?.content ?? [])
        .map((b) =>
          b.type === "text" ? `💬 ${clip(b.text)}`
          : b.type === "tool_use" ? `🔧 ${b.name} ${clip(b.input?.command ?? b.input?.file_path ?? b.input?.pattern ?? JSON.stringify(b.input), 120)}`
          : null)
        .filter(Boolean)
        .join("\n") || null;
    }
    if (e.type === "result") return `${e.is_error ? "✗" : "✓"} result (${e.num_turns ?? "?"} turns, ${((e.duration_ms ?? 0) / 1000).toFixed(1)}s)`;
    return null;
  }
  if (agent === "codex") {
    const it = e.item;
    if (e.type === "thread.started") return "· thread started";
    if (e.type === "item.completed" && it) {
      if (it.type === "agent_message") return `💬 ${clip(it.text)}`;
      if (it.type === "reasoning") return `🧠 ${clip(it.text, 120)}`;
      if (it.type === "command_execution") return `🔧 $ ${clip(it.command, 120)} → ${it.exit_code ?? "?"}`;
      if (it.type === "file_change") return `📝 ${(it.changes ?? []).map((c) => `${c.kind} ${c.path}`).join(", ")}`;
      return `· ${it.type}`;
    }
    if (e.type === "turn.completed") return "✓ turn completed";
    if (e.type === "turn.failed" || e.type === "error") return `✗ ${clip(e.message ?? e.error?.message)}`;
    return null;
  }
  if (agent === "pi") {
    if (e.type === "tool_execution_start") return `🔧 ${e.toolName} ${clip(e.args?.command ?? e.args?.path ?? JSON.stringify(e.args ?? {}), 120)}`;
    if (e.type === "message_end" && e.message?.role === "assistant") {
      const text = (e.message.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(" ");
      return text ? `💬 ${clip(text)}` : null;
    }
    if (e.type === "agent_settled" || e.type === "agent_end") return "✓ settled";
    return null;
  }
  if (agent === "opencode") {
    if (e.type === "tool_use") return `🔧 ${e.part?.tool ?? "tool"} ${clip(e.part?.state?.input?.command ?? e.part?.state?.input?.filePath ?? e.part?.state?.title ?? "", 120)}`;
    if (e.type === "text" && e.part?.text) return `💬 ${clip(e.part.text)}`;
    if (e.type === "error") return `✗ ${clip(e.error?.data?.message ?? e.error?.message ?? JSON.stringify(e.error ?? e))}`;
    return null;
  }
  if (agent === "gemini") {
    // stream-json: init, message (user, then assistant deltas), tool_use, tool_result, error, result
    if (e.type === "init") return `· session ${e.model ?? ""}`.trim();
    if (e.type === "tool_use") return `🔧 ${e.tool_name} ${clip(e.parameters?.command ?? e.parameters?.file_path ?? e.parameters?.absolute_path ?? JSON.stringify(e.parameters ?? {}), 120)}`;
    if (e.type === "tool_result" && e.status === "error") return `✗ tool: ${clip(e.error?.message)}`;
    if (e.type === "error") return `✗ ${clip(e.message ?? JSON.stringify(e))}`;
    if (e.type === "result") return e.status === "success" ? `✓ result (${e.stats?.tool_calls ?? "?"} tools, ${((e.stats?.duration_ms ?? 0) / 1000).toFixed(1)}s)` : `✗ ${clip(e.error?.message)}`;
    return null;
  }
  return null;
}

export function parseLines(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      out.push({ type: "_raw", text: line });
    }
  }
  return out;
}

// One shape for all agents: { turns, toolCalls, inputTokens, outputTokens, costUsd, model }.
export function summarizeUsage(agent, events) {
  const u = { turns: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: null, model: null };
  for (const e of events) {
    if (agent === "claude") {
      if (e.type === "system" && e.subtype === "init") u.model = e.model ?? u.model;
      if (e.type === "assistant") u.toolCalls += (e.message?.content ?? []).filter((b) => b.type === "tool_use").length;
      if (e.type === "result") {
        u.turns = e.num_turns ?? u.turns;
        u.costUsd = e.total_cost_usd ?? u.costUsd;
        u.inputTokens = (e.usage?.input_tokens ?? 0) + (e.usage?.cache_read_input_tokens ?? 0) + (e.usage?.cache_creation_input_tokens ?? 0);
        u.outputTokens = e.usage?.output_tokens ?? 0;
      }
    } else if (agent === "codex") {
      if (e.type === "item.completed" && e.item?.type === "command_execution") u.toolCalls++;
      if (e.type === "item.completed" && e.item?.type === "file_change") u.toolCalls++;
      if (e.type === "turn.completed") {
        u.turns++;
        u.inputTokens += e.usage?.input_tokens ?? 0;
        u.outputTokens += e.usage?.output_tokens ?? 0;
      }
    } else if (agent === "pi") {
      if (e.type === "tool_execution_start") u.toolCalls++;
      if (e.type === "message_end" && e.message?.role === "assistant") {
        u.turns++;
        u.model = e.message.model ?? u.model;
        u.inputTokens += e.message.usage?.input ?? 0;
        u.outputTokens += e.message.usage?.output ?? 0;
        const c = e.message.usage?.cost?.total;
        if (typeof c === "number") u.costUsd = (u.costUsd ?? 0) + c;
      }
    } else if (agent === "opencode") {
      if (e.type === "tool_use") u.toolCalls++;
      if (e.type === "step_finish") {
        u.turns++;
        u.inputTokens += e.part?.tokens?.input ?? 0;
        u.outputTokens += e.part?.tokens?.output ?? 0;
        if (typeof e.part?.cost === "number") u.costUsd = (u.costUsd ?? 0) + e.part.cost;
      }
    } else if (agent === "gemini") {
      if (e.type === "init") u.model = e.model ?? u.model;
      if (e.type === "tool_use") u.toolCalls++;
      if (e.type === "result" && e.stats) {
        u.turns = e.stats.turns ?? Math.max(1, u.turns);
        u.inputTokens = e.stats.input_tokens ?? 0;
        u.outputTokens = e.stats.output_tokens ?? 0;
      }
    }
  }
  return u;
}
