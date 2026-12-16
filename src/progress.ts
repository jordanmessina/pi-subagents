import type { Readable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import type { JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent';

/** Best-effort observation of one invocation, never evidence of completion. */
export interface RunProgress {
  name?: string;
  model?: string;
  thinking?: string;
  turns: number;
  toolCalls: number;
  activeTools: number;
  tokens: number;
  cost: number;
  activity: string;
  recentTools: string[];
  draft: string;
}

export type RunSettings = Pick<RunProgress, 'name' | 'model' | 'thinking'>;

// The TUI redraws the same snapshot every second. Keep live timing out of
// serialized progress and never retain a tool's partial output.
type ActivityClock = { startedAt?: number; updatedAt?: number };
const clocks = new WeakMap<RunProgress, ActivityClock>();

export function activityClock(progress: RunProgress) {
  return clocks.get(progress);
}

function toolLabel(name: string, args: Record<string, unknown> | undefined): string {
  // Never broadcast arbitrary arguments (commands, file contents, credentials, etc.).
  const path = ['read', 'write', 'edit', 'ls', 'find', 'grep'].includes(name) && args?.path;
  const label = typeof path === 'string' ? `${name} ${path}` : name;
  return stripVTControlCharacters(label.slice(0, 160)).replace(/[\p{Cc}\u2028\u2029]/gu, ' ');
}

export function observeProgress(
  stdout: Readable,
  settings: RunSettings,
  report: (progress: RunProgress) => void,
): void {
  const state: Omit<RunProgress, 'activeTools'> = {
    ...settings,
    turns: 0,
    toolCalls: 0,
    tokens: 0,
    cost: 0,
    activity: 'Starting Pi',
    recentTools: [],
    draft: '',
  };
  const active = new Map<string, ActivityClock & { label: string }>();
  const stream: ActivityClock = {};
  let lastUpdate = 0;
  function publish() {
    lastUpdate = performance.now();
    try {
      const first = active.values().next().value;
      const activity = first?.label ?? state.activity;
      const snapshot = {
        ...state,
        activity: active.size > 1 ? `${activity} +${active.size - 1} more` : activity,
        activeTools: active.size,
        recentTools: [...state.recentTools],
      };
      clocks.set(snapshot, first ?? stream);
      report(snapshot);
    } catch {
      // An observer must not interrupt the child or change its result.
    }
  }

  function event(e: JsonAgentSessionEvent) {
    if (typeof e?.type !== 'string') return;
    stream.updatedAt = performance.now();
    switch (e.type) {
      case 'turn_start':
        // An oversized tool result can hide its end event. No tool spans turns.
        active.clear();
        state.turns++;
        state.activity = 'Waiting for model';
        state.draft = '';
        break;
      case 'message_start':
      case 'message_end': {
        const m = e.message;
        if (m.role !== 'assistant' && m.role !== 'toolResult') return;
        if (m.role === 'assistant') {
          if (m.provider && m.model) state.model = `${m.provider}/${m.model}`;
          if (typeof m.thinkingLevel === 'string') state.thinking = m.thinkingLevel;
        } else if (e.type === 'message_start') return;
        if (e.type === 'message_end' && m.usage) {
          if (Number.isFinite(m.usage.totalTokens)) state.tokens += m.usage.totalTokens;
          if (Number.isFinite(m.usage.cost?.total)) state.cost += m.usage.cost.total;
        }
        break;
      }
      case 'message_update': {
        const update = e.assistantMessageEvent;
        const before = state.activity;
        if (update.type === 'text_delta' && typeof update.delta === 'string') {
          state.activity = 'Writing';
          state.draft = (state.draft + update.delta).slice(-500);
        } else if (update.type === 'thinking_start') state.activity = 'Thinking';
        else if (update.type === 'toolcall_start') state.activity = 'Preparing tool call';
        else return;
        if (before === state.activity && performance.now() - lastUpdate < 200) return;
        break;
      }
      case 'tool_execution_start': {
        const label = toolLabel(e.toolName, e.args);
        active.set(e.toolCallId, { label, startedAt: stream.updatedAt });
        state.toolCalls++;
        state.recentTools = [...state.recentTools.slice(-4), label];
        break;
      }
      case 'tool_execution_update': {
        const tool = active.get(e.toolCallId);
        if (tool) tool.updatedAt = stream.updatedAt;
        return; // The existing UI tick handles even very chatty tools.
      }
      case 'tool_execution_end':
        active.delete(e.toolCallId);
        state.activity = 'Finishing turn';
        break;
      case 'auto_retry_start':
        state.activity = `Retrying (${e.attempt}/${e.maxAttempts})`;
        break;
      case 'compaction_start':
        state.activity = 'Compacting context';
        break;
      case 'agent_settled':
        active.clear();
        state.activity = 'Finishing';
        break;
      default:
        return;
    }
    publish();
  }

  // Split only on LF, not Unicode line separators. Keep draining even when a
  // frame (e.g. an image or agent_end with a full transcript) is too large.
  let pending = '';
  let skipping = false;
  function consume(chunk: string) {
    let start = 0;
    while (start < chunk.length) {
      const lf = chunk.indexOf('\n', start);
      const end = lf < 0 ? chunk.length : lf;
      if (pending.length + end - start > 256 * 1024) skipping = true;
      if (!skipping) pending += chunk.slice(start, end);
      if (lf < 0) break;
      if (!skipping && pending.trim()) {
        try {
          event(JSON.parse(pending) as JsonAgentSessionEvent);
        } catch {
          // Ignore malformed progress records, not errors in the saved session.
        }
      }
      pending = '';
      skipping = false;
      start = lf + 1;
    }
  }
  stdout.setEncoding('utf8');
  stdout.on('data', consume);
  stdout.on('error', () => {
    /* Progress is optional; still await exit and read the session. */
  });
  stdout.once('end', () => consume('\n'));
  publish();
}
