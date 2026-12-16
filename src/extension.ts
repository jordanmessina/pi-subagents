import path from 'node:path';
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  continueSession,
  failureResult,
  inspectSession,
  readSession,
  resolveSession,
  result,
  start,
  thinkingLevels,
  type RunResult,
  type SessionLocation,
} from './core.ts';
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
    'Full native session JSONL path (preferred), exact ID, or unique name in the selected workspace/sessionDir.',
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
    Type.String({
      description:
        'Pi tool selection for this invocation, e.g. read,grep,find,ls. Omitted means normal Pi configuration; repeat on continuation to retain restrictions.',
    }),
  ),
  clean: Type.Optional(
    Type.Boolean({
      description:
        'Default false. Disable discovered extensions, MCP, skills, and prompt templates for this invocation only. Repeat on continuation to retain these restrictions; not a sandbox.',
    }),
  ),
};
const runOutput = Type.Object({
  name: Type.Union([Type.String(), Type.Null()]),
  sessionId: Type.String(),
  sessionFile: Type.String(),
  model: Type.Union([Type.String(), Type.Null()]),
  thinking: Type.Union([Type.String(), Type.Null()]),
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
  'These calls block until the child Pi process exits. Parallel calls must use different sessions.',
  'Never run two writers against one session. Await its current call before continuing it; this also applies to interactive sessions.',
  'Keep the returned sessionFile in context for follow-ups. Use subagent_inspect only when you need more than the final answer.',
  'Child sessions share filesystem permissions and credentials. Use separate worktrees for concurrent writers.',
  'Repeat tools/clean restrictions on each continuation. Structured failures have an error field and include native session identity when known; inspect before retrying.',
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
    name: response.name ?? null,
    sessionId: response.sessionId,
    sessionFile: response.sessionFile,
    model: response.model ?? null,
    thinking: response.thinking ?? null,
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

function json(value: unknown): NonNullable<AgentToolResult['structuredContent']> {
  return JSON.parse(JSON.stringify(value)) as NonNullable<AgentToolResult['structuredContent']>;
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
    promptSnippet: 'Run a task in a new, isolated Pi conversation and wait for its final answer.',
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
      'Continue an existing Pi session and wait for its entire new final answer without wrapper truncation. Restores history, workspace, and saved model/reasoning unless overridden. Repeat tools/clean restrictions for this invocation. Never call while another writer is using this session. Failures return structured errors with session identity when known.',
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
      'Read native Pi JSONL without launching a model or modifying it. Default summary returns session identity, latest assistant, and tool calls/results; history returns all raw entries; result returns final text. Returns full data without wrapper truncation, both directly and through codemode. This is a snapshot read, not a completion check.',
    promptSnippet:
      'Inspect a subagent’s native session history or retrieve its final answer without a model call.',
    namespace,
    executionMode: 'parallel',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    parameters: Type.Object({
      session: sessionReference,
      view: Type.Optional(
        Type.Union([Type.Literal('summary'), Type.Literal('history'), Type.Literal('result')], {
          description:
            'Default summary: data is a session/tool overview object. history: data is a raw entry array. result: data is final text.',
        }),
      ),
      cwd: common.cwd,
      sessionDir: common.sessionDir,
    }),
    outputSchema: Type.Union([
      Type.Object({ sessionFile: Type.String(), view: Type.String(), data: Type.Unknown() }),
      errorOutput,
    ]),
    renderCall: renderCall('inspect'),
    renderResult,
    async execute(_id, params, signal, _onUpdate, ctx) {
      try {
        operationSignal(signal).throwIfAborted();
        const sessionFile = resolveSession(params.session, location(params, ctx));
        const view = params.view ?? 'summary';
        const data =
          view === 'history'
            ? readSession(sessionFile).entries
            : view === 'result'
              ? result(sessionFile)
              : inspectSession(sessionFile);
        const structuredContent = { sessionFile, view, data: json(data) };
        return {
          content: content(structuredContent),
          details: { sessionFile },
          structuredContent,
        };
      } catch (error) {
        return failed(error);
      }
    },
  });
}
