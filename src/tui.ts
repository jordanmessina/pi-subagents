import path from 'node:path';
import {
  getMarkdownTheme,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
  type ToolRenderers,
  type ToolRenderResultOptions,
} from '@earendil-works/pi-coding-agent';
import {
  Container,
  Markdown,
  Text,
  TruncatedText,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import type { SessionInspection } from './core.ts';
import { activityClock, type RunProgress } from './progress.ts';
import type { SessionSettings } from './settings.ts';

export interface ToolDetails {
  sessionFile?: string | null;
  sessionId?: string | null;
  elapsedMs?: number;
  progress?: RunProgress;
  stats?: Pick<RunProgress, 'turns' | 'toolCalls' | 'tokens' | 'cost'>;
  cancelled?: boolean;
}

type Context = Parameters<NonNullable<ToolRenderers['renderResult']>>[3] & {
  args: Args;
  // Older Pi versions don't inject keybinding helpers.
  keyText?: (binding: 'app.tools.expand') => string;
};

type Args = {
  name?: string;
  session?: string;
  prompt?: string;
  view?: string;
  ref?: string;
  filter?: string;
};

function plain(text: string): string {
  return stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

function brief(text: string): string {
  return plain(text.slice(0, 300)).replace(/\s+/g, ' ').trim();
}

function elapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function label(ref: string): string {
  const file = path.basename(ref, '.jsonl');
  return brief(file.match(/(?:^|_)([a-f0-9]{8})-[a-f0-9-]{27}$/i)?.[1] ?? file);
}

export function renderCall(action: 'start' | 'continue' | 'inspect') {
  return (args: Args, theme: Theme, context: Context) => {
    const title = action === 'start' ? 'subagent' : `subagent ${action}`;
    const ref = args.name ? brief(args.name) : label(args.session || '…');
    const header = theme.fg('toolTitle', theme.bold(title)) + ' ' + theme.fg('accent', ref);
    if (action === 'inspect')
      return new TruncatedText(
        header +
          theme.fg('muted', ` · ${brief(args.ref ?? args.filter ?? args.view ?? 'summary')}`),
      );
    const prompt = args.prompt ?? '';
    if (context.expanded) return new Text(header + '\n' + theme.fg('muted', plain(prompt)), 0, 0);
    return new TruncatedText(header + theme.fg('muted', ` · ${brief(prompt)}`));
  };
}

function metadata(parts: (string | false | undefined)[]): string {
  return parts
    .filter((part): part is string => !!part)
    .map(brief)
    .join(' · ');
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function metrics(stats: ToolDetails['stats']): string[] {
  if (!stats) return [];
  const { turns, toolCalls, tokens, cost } = stats;
  return [
    count(turns, 'turn'),
    count(toolCalls, 'tool'),
    ...(tokens ? [`${tokens.toLocaleString('en-US')} tokens`] : []),
    ...(cost ? [`$${cost.toFixed(3)}`] : []),
  ];
}

/** Keep the keybinding legible in a split pane; never show half a shortcut. */
function compactSummary(summary: string, key: string, theme: Theme) {
  const full = `  ${key} to expand`;
  const short = `  ${key}`;
  const used = visibleWidth(summary);
  return {
    invalidate() {},
    render(width: number) {
      const space = width - used;
      const hint = [full, short].find((s) => key && visibleWidth(s) <= space);
      return new TruncatedText(summary + (hint ? theme.fg('dim', hint) : '')).render(width);
    },
  };
}

function running(p: RunProgress, ms: number, theme: Theme): string {
  const last = !p.activeTools && p.recentTools.at(-1);
  const { startedAt, updatedAt } = activityClock(p) ?? {};
  const now = performance.now();
  let timing = '';
  if (startedAt !== undefined && now - startedAt >= 5000) {
    const tool = p.activeTools > 1 ? 'first tool' : 'tool';
    const update =
      updatedAt === undefined ? 'no updates yet' : `last update ${elapsed(now - updatedAt)} ago`;
    timing = ` · ${tool} ${elapsed(now - startedAt)} · ${update}`;
  } else if (!p.activeTools && updatedAt !== undefined && now - updatedAt >= 5000) {
    timing = ` · last event ${elapsed(now - updatedAt)} ago`;
  }
  return (
    theme.fg('warning', `● ${elapsed(ms)}`) +
    '  ' +
    theme.fg('toolOutput', brief(p.activity)) +
    theme.fg('dim', timing + (last ? ` · last: ${brief(last)}` : ''))
  );
}

// Pi replays tool results with content and details only. Decode the envelope
// rather than persisting a second copy of the answer or reading a later session.
function envelope(raw: string) {
  try {
    return JSON.parse(raw) as {
      name?: string;
      model?: string;
      thinking?: string;
      text?: string;
      settings?: SessionSettings;
      toolErrors?: number;
      view?: string;
      nextOffset?: number;
      total?: number;
      type?: string;
      error?: { message: string };
      data?: unknown;
    };
  } catch {
    return { text: raw };
  }
}

export function renderResult(
  result: AgentToolResult<ToolDetails>,
  { expanded, isPartial }: ToolRenderResultOptions,
  theme: Theme,
  context: Context,
) {
  const box = new Container();
  const row = (text: string) => box.addChild(new TruncatedText(text));
  const line = (text: string) => box.addChild(new Text(text, 0, 0));
  const details = result.details ?? {};
  const ms = details.elapsedMs ?? context.durationMs;
  const raw = result.content.find((block) => block.type === 'text')?.text ?? '';
  const p = details.progress;
  if (isPartial) {
    if (!p) return new TruncatedText(theme.fg('warning', brief(raw)));
    row(running(p, ms ?? 0, theme));
    const meta = [
      context.args?.session && context.args.session !== p.name && p.name,
      p.model,
      p.thinking,
      ...metrics(p),
    ];
    row(theme.fg('muted', metadata(meta)));
    if (expanded) {
      for (const tool of p.recentTools) row(theme.fg('dim', `  → ${brief(tool)}`));
      if (p.draft) line(theme.fg('toolOutput', plain(p.draft)));
    }
    return box;
  }

  const data = envelope(raw);
  const failed = context.isError || result.isError || data.error;
  const status = details.cancelled
    ? '■ Cancelled'
    : failed
      ? '✗ Failed'
      : data.toolErrors
        ? `⚠ ${count(data.toolErrors, 'tool error')}`
        : data.view
          ? '✓ Read'
          : '✓ Done';
  const meta = [
    ms !== undefined && elapsed(ms),
    context.args?.session && context.args.session !== data.name && data.name,
    data.model,
    data.thinking,
    ...metrics(details.stats),
  ];
  const key = context.keyText?.('app.tools.expand') ?? 'ctrl+o';
  const summary =
    theme.fg(failed ? 'error' : data.toolErrors ? 'warning' : 'success', status) +
    theme.fg('muted', '  ' + metadata(meta));
  if (expanded) line(summary);
  else box.addChild(compactSummary(summary, key, theme));
  if (expanded && data.settings) {
    const { clean, tools } = data.settings;
    line(
      theme.fg('muted', `clean: ${clean} · tools: ${tools === null ? 'Pi-managed' : plain(tools)}`),
    );
  }
  if (expanded && details.sessionFile) line(theme.fg('dim', plain(details.sessionFile)));

  if (data.nextOffset !== undefined)
    row(theme.fg('muted', `More available · offset ${data.nextOffset}`));
  const text =
    data.error?.message ?? data.text ?? (typeof data.data === 'string' ? data.data : undefined);
  if (text !== undefined) {
    if (!expanded) row(theme.fg(failed ? 'error' : 'toolOutput', brief(text)));
    else if (failed) line(theme.fg('error', plain(text)));
    else box.addChild(new Markdown(plain(text), 0, 0, getMarkdownTheme()));
  } else if (expanded) {
    line(theme.fg('toolOutput', plain(JSON.stringify(data.data, null, 2) ?? raw)));
  } else if (data.view === 'content') {
    const info = data.data as { preview?: string; sizeBytes?: number } | null;
    row(
      theme.fg(
        'toolOutput',
        data.type === 'image'
          ? `${brief(info?.preview ?? 'Image')} · ${info?.sizeBytes} bytes`
          : brief(JSON.stringify(data.data)),
      ),
    );
  } else if (Array.isArray(data.data)) {
    row(theme.fg('toolOutput', `${data.data.length} history entries`));
  } else {
    // Older saved inspections have full arrays and no totals.
    const info = data.data as Partial<SessionInspection> | undefined;
    const calls = info?.totals?.toolCalls ?? info?.toolCalls?.length ?? 0;
    const results = info?.totals?.toolResults ?? info?.toolResults?.length ?? 0;
    row(
      theme.fg(
        'toolOutput',
        metadata([
          info?.name ?? 'Session',
          count(calls, 'tool call'),
          count(results, 'result'),
          info?.totals?.images ? count(info.totals.images, 'image') : false,
          info?.truncated && 'recent previews only',
        ]),
      ),
    );
  }
  return box;
}

/** Nested tools (notably codemode) have no transcript row of their own. */
export function installNestedProgress(pi: ExtensionAPI): void {
  const children = new Map<string, { name: string; progress: RunProgress; ms: number }>();
  const key = 'pi-subagents:running';
  let redraw: (() => void) | undefined;
  function refresh(ctx: ExtensionContext) {
    if (!children.size) {
      redraw = undefined;
      return ctx.ui.setWidget(key, undefined);
    }
    if (redraw) return redraw();
    ctx.ui.setWidget(key, (tui, theme) => {
      redraw = () => tui.requestRender();
      return {
        invalidate() {},
        render(width) {
          const rows = [...children.values()]
            .slice(0, 5)
            .map(
              ({ name, progress, ms }) =>
                theme.fg('accent', `${name}  `) +
                running(progress, ms, theme) +
                theme.fg('muted', ` · ${count(progress.toolCalls, 'tool')}`),
            );
          if (children.size > rows.length)
            rows.push(theme.fg('dim', `+${children.size - rows.length} more subagents`));
          return rows.map((row) => truncateToWidth(row, width));
        },
      };
    });
  }
  pi.on('tool_execution_update', (event, ctx) => {
    if (
      ctx.mode !== 'tui' ||
      !event.parentToolCallId ||
      !['subagent_start', 'subagent_continue'].includes(event.toolName)
    )
      return;
    const details = event.partialResult?.details as ToolDetails | undefined;
    if (!details?.progress) return;
    const name = details.progress.name
      ? brief(details.progress.name)
      : label(event.args?.session || 'subagent');
    children.set(event.toolCallId, {
      name,
      progress: details.progress,
      ms: details.elapsedMs ?? 0,
    });
    refresh(ctx);
  });
  pi.on('tool_execution_end', (event, ctx) => {
    if (children.delete(event.toolCallId)) refresh(ctx);
  });
  pi.on('session_shutdown', (_event, ctx) => {
    if (!children.size) return;
    children.clear();
    refresh(ctx);
  });
}
