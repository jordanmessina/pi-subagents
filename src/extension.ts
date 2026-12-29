import path from 'node:path';
import {
  DEFAULT_MAX_BYTES,
  type AgentToolResult,
  type AgentToolUpdateCallback,
  type ExtensionAPI,
  type ExtensionToolContext,
} from '@earendil-works/pi-coding-agent';
import { getImageDimensions } from '@earendil-works/pi-tui';
import { Type } from 'typebox';
import {
  continueSession,
  failureResult,
  readSession,
  resolveSession,
  result,
  start,
  thinkingLevels,
  type RunResult,
  type SessionLocation,
} from './core.ts';
import { discover, historyPage, resultPage, retrieve, type ImageBlock } from './inspection.ts';
import type { RunProgress } from './progress.ts';
import { installNestedProgress, renderCall, renderResult, type ToolDetails } from './tui.ts';

const thinking = Type.Union(
  thinkingLevels.map((level) => Type.Literal(level)),
  {
    description:
      'Reasoning level. Starts inherit the parent level; continuations retain their saved level unless overridden. Pi clamps to model capabilities.',
  },
);
const sessionReference = Type.String({
  minLength: 1,
  description:
    'Unique name or exact ID in the selected session directory, or full native JSONL path anywhere.',
});
const common = {
  model: Type.Optional(
    Type.String({
      description:
        'Provider/model ID. Starts inherit the parent model; continuations retain their saved model unless overridden.',
    }),
  ),
  thinking: Type.Optional(thinking),
  cwd: Type.Optional(
    Type.String({
      description:
        'Workspace; starts default to the parent workspace. Continuations restore their saved workspace; a conflicting explicit cwd is rejected.',
    }),
  ),
  sessionDir: Type.Optional(
    Type.String({
      description:
        'Native Pi session directory for storage or name/ID lookup; full session paths do not require it.',
    }),
  ),
  tools: Type.Optional(
    Type.Union([Type.String({ minLength: 1 }), Type.Null()], {
      description:
        'Pi tool selection, e.g. read,grep,find,ls. Omit to inherit on continuation. Explicit null leaves selection to Pi, which may restore its previous tools.',
    }),
  ),
  clean: Type.Optional(
    Type.Boolean({
      description:
        'Disable discovered extensions, MCP, skills and prompt templates. Starts default to false; omit to inherit on continuation. Not a sandbox.',
    }),
  ),
};
const runOutput = Type.Object({
  run: Type.String(),
  name: Type.Union([Type.String(), Type.Null()]),
  sessionId: Type.String(),
  sessionFile: Type.String(),
  model: Type.Union([Type.String(), Type.Null()]),
  thinking: Type.Union([Type.String(), Type.Null()]),
  settings: Type.Object({ tools: Type.Union([Type.String(), Type.Null()]), clean: Type.Boolean() }),
  toolErrors: Type.Integer({ minimum: 0 }),
  text: Type.String(),
});
const errorOutput = Type.Object({
  sessionFile: Type.Union([Type.String(), Type.Null()]),
  sessionId: Type.Union([Type.String(), Type.Null()]),
  name: Type.Union([Type.String(), Type.Null()]),
  error: Type.Object({
    name: Type.String(),
    message: Type.String(),
    code: Type.Optional(Type.String()),
  }),
});
const guidelines = [
  'Issue independent starts together in one turn to run in parallel; no wrapper needed. Each waits for its own child to exit.',
  'Never run two writers against one session. Await its current call before continuing it; this also applies to interactive sessions.',
  'Use a unique name for follow-ups in the same session directory; keep sessionFile for use elsewhere. No inspection needed to get the full answer.',
  'Tools and clean are saved on the child branch. Do not broaden them without authorization. Children share filesystem permissions and credentials; use separate worktrees for concurrent edits.',
  'Check error for execution failures. toolErrors counts this run’s failed tool results, even if recovered. Verify the answer before dependent work; ask for checkable outputs.',
];
const namespace = {
  name: 'subagents',
  description:
    'Independent Pi sessions with blocking start, continuation, and native-history inspection.',
  instructions: guidelines.join('\n'),
};

function location(params: SessionLocation, ctx: ExtensionToolContext): SessionLocation {
  const cwd = params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd;
  const sessionDir = params.sessionDir
    ? path.resolve(ctx.cwd, params.sessionDir)
    : cwd === ctx.cwd
      ? ctx.sessionManager.getSessionDir()
      : undefined;
  return { cwd, sessionDir };
}

/** Native extension calls receive the entire result, just like structured callers. */
function content(value: unknown): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

function answer(response: RunResult) {
  const structuredContent = {
    run: response.run,
    name: response.name ?? null,
    sessionId: response.sessionId,
    sessionFile: response.sessionFile,
    model: response.model ?? null,
    thinking: response.thinking ?? null,
    settings: response.settings,
    toolErrors: response.toolErrors,
    text: response.text,
  };
  return {
    content: content(structuredContent),
    details: { sessionFile: response.sessionFile, sessionId: response.sessionId },
    structuredContent,
    usage: response.usage,
  };
}

function failed(error: unknown) {
  const structuredContent = { ...failureResult(error) };
  return {
    isError: true,
    content: content(structuredContent),
    details: { sessionFile: structuredContent.sessionFile, sessionId: structuredContent.sessionId },
    structuredContent,
  };
}

async function runTool(
  signal: AbortSignal,
  onUpdate: AgentToolUpdateCallback<ToolDetails> | undefined,
  work: (onProgress: (progress: RunProgress) => void) => Promise<RunResult>,
): Promise<AgentToolResult<ToolDetails>> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let progress: RunProgress | undefined;
  function update() {
    if (!progress || signal.aborted) return;
    try {
      onUpdate?.({
        content: [{ type: 'text', text: progress.activity }],
        details: { progress, elapsedMs: elapsed() },
      });
    } catch {
      // The UI may have gone away during a clock tick or shutdown.
    }
  }
  // The clock keeps moving even while a provider or tool is silent.
  const clock = onUpdate && setInterval(update, 1000).unref();
  let result: AgentToolResult<ToolDetails>;
  try {
    result = answer(
      await work((snapshot) => {
        progress = snapshot;
        update();
      }),
    );
  } catch (error) {
    result = failed(error);
  } finally {
    clearInterval(clock);
  }
  result.details.elapsedMs = elapsed();
  if (signal.aborted) result.details.cancelled = true;
  if (progress) {
    result.details.stats = {
      turns: progress.turns,
      toolCalls: progress.toolCalls,
      tokens: result.usage?.totalTokens ?? progress.tokens,
      cost: result.usage?.cost.total ?? progress.cost,
    };
  }
  return result;
}

function inspectionResult(
  sessionFile: string,
  view: string,
  page: { data: unknown },
  image?: ImageBlock,
): AgentToolResult<ToolDetails> {
  // Only an explicit image ref may carry pixels. Pi sends the native block to
  // the model; codemode can call image(response.image) without printing base64.
  const text = JSON.stringify({ sessionFile, view, ...page });
  if (Buffer.byteLength(text) > DEFAULT_MAX_BYTES)
    throw new Error(
      'Inspection metadata exceeds the 50 KiB limit. Read the native session file instead.',
    );
  return {
    content: [{ type: 'text', text }, ...(image ? [image] : [])],
    details: { sessionFile },
    structuredContent: image ? { ...JSON.parse(text), image } : JSON.parse(text),
  };
}

export default function extension(pi: ExtensionAPI): void {
  installNestedProgress(pi);
  const shutdown = new AbortController();
  pi.on('session_shutdown', () => shutdown.abort(new Error('Parent Pi session shut down.')));
  const operationSignal = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;

  pi.registerTool({
    name: 'subagent_start',
    label: 'Start subagent',
    description:
      'Start a fresh, named Pi session and wait for its final answer. Starts inherit parent workspace/model/reasoning unless overridden. Returns native session identity and the entire final answer without wrapper truncation, or a structured error; no sidecar files. Independent sessions can run concurrently.',
    promptSnippet: 'Run a task in a separate Pi conversation and wait for its final answer.',
    promptGuidelines: guidelines,
    namespace,
    executionMode: 'parallel',
    parameters: Type.Object({
      name: Type.String({ minLength: 1 }),
      prompt: Type.String({ minLength: 1 }),
      ...common,
    }),
    outputSchema: Type.Union([runOutput, errorOutput]),
    renderCall: renderCall('start'),
    renderResult,
    async execute(_id, params, signal, onUpdate, ctx) {
      const childSignal = operationSignal(signal);
      return runTool(childSignal, onUpdate, (onProgress) =>
        start({
          ...params,
          ...location(params, ctx),
          model: params.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
          thinking: params.thinking ?? ctx.thinkingLevel,
          signal: childSignal,
          onProgress,
        }),
      );
    },
  });

  pi.registerTool({
    name: 'subagent_continue',
    label: 'Continue subagent',
    description:
      'Continue an idle Pi session and wait for its full new answer. Restores history, workspace, model, reasoning, tools and clean. Overrides persist. For older or unmanaged sessions without saved settings, explicitly supply both tools and clean once.',
    promptSnippet: 'Send a follow-up to a completed subagent session and wait for its new answer.',
    promptGuidelines: guidelines,
    namespace,
    executionMode: 'parallel',
    parameters: Type.Object({
      session: sessionReference,
      prompt: Type.String({ minLength: 1 }),
      ...common,
    }),
    outputSchema: Type.Union([runOutput, errorOutput]),
    renderCall: renderCall('continue'),
    renderResult,
    async execute(_id, params, signal, onUpdate, ctx) {
      const childSignal = operationSignal(signal);
      return runTool(childSignal, onUpdate, (onProgress) => {
        const lookup = location(params, ctx);
        const sessionFile = resolveSession(params.session, lookup);
        return continueSession(sessionFile, {
          ...params,
          cwd: params.cwd ? lookup.cwd : undefined,
          signal: childSignal,
          onProgress,
        });
      });
    },
  });

  pi.registerTool({
    name: 'subagent_inspect',
    label: 'Inspect subagent',
    description:
      'Inspect a saved child without running it. Pass session alone for recent previews, sizes and refs. Copy a ref into {session, ref} to fetch just that text, JSON or native image. Only an explicit image ref returns pixels (up to 5 MiB; in codemode use image(response.image)). Text/JSON capped at 50 KiB; pass nextOffset as offset for more. Snapshot, not a completion check.',
    promptSnippet: 'Inspect a saved subagent; pass back a ref to retrieve one item.',
    namespace,
    executionMode: 'parallel',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    parameters: Type.Object({
      session: sessionReference,
      ref: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'Copy from recent to fetch one item. Omit view.',
        }),
      ),
      run: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'Optional run from start/continue. Restricts inspection to that invocation.',
        }),
      ),
      filter: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'Summary: images, errors, or an exact tool name.',
        }),
      ),
      view: Type.Optional(
        Type.Union([Type.Literal('summary'), Type.Literal('history'), Type.Literal('result')], {
          description:
            'summary (default): discover refs, newest first. history: sanitized entries in file order. result: final answer text.',
        }),
      ),
      offset: Type.Optional(
        Type.Integer({
          minimum: 0,
          description:
            'Zero-based item (summary), entry (history) or character (text). Defaults to 0.',
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: 'Maximum items, entries or characters to return.',
        }),
      ),
      cwd: common.cwd,
      sessionDir: common.sessionDir,
    }),
    outputSchema: Type.Union([
      Type.Object({
        sessionFile: Type.String(),
        view: Type.String(),
        data: Type.Unknown(),
        type: Type.Optional(Type.String()),
        image: Type.Optional(
          Type.Object({
            type: Type.Literal('image'),
            mimeType: Type.String(),
            data: Type.String(),
          }),
        ),
        total: Type.Optional(Type.Integer()),
        nextOffset: Type.Optional(Type.Integer()),
      }),
      errorOutput,
    ]),
    renderCall: renderCall('inspect'),
    renderResult,
    async execute(_id, params, signal, _onUpdate, ctx) {
      try {
        operationSignal(signal).throwIfAborted();
        const sessionFile = resolveSession(params.session, location(params, ctx));
        const { view = 'summary', ref, run, filter, offset, limit } = params;
        if (ref !== undefined && params.view !== undefined)
          throw new Error('Pass ref without view.');
        if (filter !== undefined && (ref !== undefined || view !== 'summary'))
          throw new Error('Use filter only to discover refs.');
        if (view === 'result')
          return inspectionResult(
            sessionFile,
            view,
            resultPage(result(sessionFile, { run }), offset, limit),
          );
        const snapshot = readSession(sessionFile, { run });
        const options = { offset, limit, filter, dimensions: getImageDimensions };
        if (ref !== undefined) {
          const { page, image } = retrieve(snapshot, ref, options);
          return inspectionResult(sessionFile, 'content', page, image);
        }
        if (view === 'history')
          return inspectionResult(sessionFile, view, historyPage(snapshot.entries, offset, limit));
        return inspectionResult(sessionFile, view, discover(snapshot, options));
      } catch (error) {
        const failure = failed(error);
        return Buffer.byteLength(failure.content[0]!.text) <= DEFAULT_MAX_BYTES
          ? failure
          : failed(
              new Error('Inspection error exceeds the 50 KiB limit. Check the session reference.'),
            );
      }
    },
  });
}
