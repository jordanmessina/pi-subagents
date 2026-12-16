import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DefaultResourceLoader,
  initTheme,
  SettingsManager,
  ToolExecutionComponent,
  type AgentToolResult,
  type Extension,
  type ExtensionToolContext,
  type ToolRenderers,
} from '@earendil-works/pi-coding-agent';
import {
  stripTerminalSequences,
  visibleWidth,
  type Component,
  type TUI,
} from '@earendil-works/pi-tui';
import { resolveSession } from '../src/core.ts';
import { observeProgress, type RunProgress } from '../src/progress.ts';
import { renderResult, type ToolDetails } from '../src/tui.ts';
import { fixture, until } from './helpers.ts';

interface RunData {
  name: string | null;
  sessionId: string;
  sessionFile: string;
  model: string | null;
  thinking: string | null;
  settings: { tools: string | null; clean: boolean };
  toolErrors: number;
  text: string;
}

async function load(entry: string, cwd: string, agentDir: string): Promise<Extension> {
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [entry],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions.find((item) => item.tools.has('subagent_start'));
  assert.ok(extension, 'Pi must load the entrypoint and register its tools');
  return extension;
}

function context(cwd: string, sessions: string): ExtensionToolContext {
  return {
    cwd,
    sessionManager: { getSessionDir: () => sessions },
    model: { provider: 'test', id: 'parent' },
    thinkingLevel: 'medium',
  } as unknown as ExtensionToolContext;
}

test('Pi loads source and compiled extensions; tools share blocking execution/continuation', async (t) => {
  const { workspace, sessions, temp } = fixture(t);
  for (const [label, entry] of [
    ['source', '../src/extension.ts'],
    ['compiled', '../dist/extension.js'],
    ['package', '../'],
  ] as const) {
    const extension = await load(
      fileURLToPath(new URL(entry, import.meta.url)),
      workspace,
      path.join(temp, 'agent'),
    );
    assert.deepEqual([...extension.tools.keys()].sort(), [
      'subagent_continue',
      'subagent_inspect',
      'subagent_start',
    ]);
    const ctx = context(workspace, sessions);
    const call = async (name: string, params: Record<string, unknown>) => {
      const tool = extension.tools.get(name)!.definition;
      assert.equal(tool.executionMode, 'parallel');
      assert.ok(tool.outputSchema);
      return tool.execute('test-call', params, undefined, undefined, ctx);
    };
    const started = await call('subagent_start', { name: `extension-${label}`, prompt: 'hello' });
    const a = started.structuredContent as unknown as RunData;
    assert.equal(a.text, 'Final: hello 😀\u2028\u2029');
    assert.equal(a.model, 'test/parent');
    assert.equal(a.thinking, 'medium');
    assert.equal(started.usage?.totalTokens, 11);
    const continued = await call('subagent_continue', {
      session: a.sessionFile,
      prompt: 'follow-up',
      thinking: 'low',
    });
    const b = continued.structuredContent as unknown as RunData;
    assert.equal(b.sessionFile, a.sessionFile);
    assert.equal(b.sessionId, a.sessionId);
    assert.equal(b.text, 'Final: follow-up 😀\u2028\u2029');
    assert.equal(b.thinking, 'low');
    assert.equal(continued.usage?.totalTokens, 11); // Don't re-count the first call.
    const size = fs.statSync(a.sessionFile).size;
    const inspected = await call('subagent_inspect', { session: a.sessionFile, view: 'history' });
    const history = inspected.structuredContent as unknown as { data: unknown[] };
    assert.ok(history.data.length > 4);
    assert.equal(fs.statSync(a.sessionFile).size, size);
    const snapshot = await call('subagent_inspect', { session: a.sessionFile, view: 'result' });
    assert.equal((snapshot.structuredContent as unknown as { data: string }).data, b.text);
    const large = await call('subagent_start', { name: 'large', prompt: 'x'.repeat(20000) });
    assert.ok((large.structuredContent as unknown as RunData).text.length > 20000);
    assert.ok(large.content[0]?.type === 'text');
    const shown = JSON.parse(large.content[0].text) as RunData;
    assert.deepEqual(shown, large.structuredContent);
    assert.equal(shown.text, `Final: ${'x'.repeat(20000)} 😀\u2028\u2029`);
    assert.ok(Buffer.byteLength(large.content[0].text) > 12 * 1024);
    const inspection = await call('subagent_inspect', { session: shown.sessionFile });
    assert.ok(inspection.content[0]?.type === 'text');
    const inspectionResult = JSON.parse(inspection.content[0].text) as {
      sessionFile: string;
      view: string;
      data: unknown;
    };
    assert.deepEqual(inspectionResult, inspection.structuredContent);
    assert.equal(inspectionResult.sessionFile, shown.sessionFile);
    assert.equal(inspectionResult.view, 'summary');
    assert.ok(Buffer.byteLength(inspection.content[0].text) > 12 * 1024);
    assert.ok(extension.tools.get('subagent_inspect')!.definition.promptSnippet);
    assert.ok(fs.readdirSync(sessions).every((file) => file.endsWith('.jsonl')));
  }
});

test('extension abort signal and session shutdown cancel owned child work', async (t) => {
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const ctx = context(workspace, sessions);
  const controller = new AbortController();
  const start = extension.tools.get('subagent_start')!.definition;
  const updates: ToolDetails[] = [];
  const args = { name: 'abort-tool', prompt: 'wait' };
  const first = start.execute(
    'abort',
    args,
    controller.signal,
    (partial) => updates.push(partial.details as ToolDetails),
    ctx,
  );
  // Silent children still get a clock tick without polling the transcript.
  await until(() =>
    updates.some((u) => u.progress?.activity === 'Thinking' && u.elapsedMs! >= 950),
  );
  controller.abort(new Error('cancelled by tool signal'));
  const cancelled = await first;
  assert.equal(cancelled.isError, true);
  initTheme('dark');
  assert.match(display(extension, 'subagent_start', args)(cancelled), /Cancelled/);
  const failure = cancelled.structuredContent as unknown as {
    sessionFile: string;
    error: { message: string };
  };
  assert.match(failure.error.message, /cancelled/);
  assert.ok(fs.existsSync(failure.sessionFile));

  const second = start.execute(
    'shutdown',
    { name: 'shutdown-tool', prompt: 'wait' },
    undefined,
    undefined,
    ctx,
  );
  await until(() => {
    try {
      return Boolean(resolveSession('shutdown-tool', { sessionDir: sessions }));
    } catch {
      return false;
    }
  });
  for (const handler of extension.handlers.get('session_shutdown') ?? []) {
    await handler({ type: 'session_shutdown' }, ctx);
  }
  const stopped = await second;
  assert.equal(stopped.isError, true);
  assert.match(
    (stopped.structuredContent as unknown as { error: { message: string } }).error.message,
    /shut down/,
  );
});

test('native and programmatic callers receive structured failures with recovery identity', async (t) => {
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const ctx = context(workspace, sessions);
  const start = extension.tools.get('subagent_start')!.definition;
  for (const prompt of ['provider-error', 'post-response-error', 'startup-error']) {
    const response = await start.execute(
      'failure',
      { name: `failed-${prompt}`, prompt },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(response.isError, true);
    const data = response.structuredContent as unknown as {
      sessionFile: string | null;
      sessionId: string | null;
      error: { message: string };
    };
    assert.ok(data.error.message);
    assert.ok(data.sessionId);
    if (prompt === 'startup-error') assert.equal(data.sessionFile, null);
    else
      assert.equal(data.sessionFile, resolveSession(`failed-${prompt}`, { sessionDir: sessions }));
    assert.ok(response.content[0]?.type === 'text');
    const displayed = JSON.parse(response.content[0].text);
    assert.equal(displayed.error.message, data.error.message);
    assert.equal(displayed.sessionFile, data.sessionFile);
    assert.deepEqual(displayed, data);
  }
});

test('direct extension calls receive entire large Unicode answers and inspection data', async (t) => {
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const ctx = context(workspace, sessions);
  const start = extension.tools.get('subagent_start')!.definition;
  const prompt = '\"\\\\\n😀\u0001'.repeat(10000) + 'END_OF_LARGE_RESULT';
  const response = await start.execute(
    'unicode',
    { name: 'unicode-answer', prompt },
    undefined,
    undefined,
    ctx,
  );
  assert.ok(response.content[0]?.type === 'text');
  const shown = JSON.parse(response.content[0].text);
  const full = response.structuredContent as unknown as RunData;
  assert.equal(full.text, `Final: ${prompt} 😀\u2028\u2029`);
  assert.deepEqual(shown, full);
  assert.ok(shown.text.endsWith('END_OF_LARGE_RESULT 😀\u2028\u2029'));
  assert.ok(Buffer.byteLength(response.content[0].text) > 50 * 1024);
  const inspect = extension.tools.get('subagent_inspect')!.definition;
  for (const view of ['summary', 'history', 'result']) {
    const inspection = await inspect.execute(
      'large-inspect',
      { session: full.sessionFile, view },
      undefined,
      undefined,
      ctx,
    );
    assert.ok(inspection.content[0]?.type === 'text');
    const displayed = JSON.parse(inspection.content[0].text) as { data: unknown };
    assert.deepEqual(displayed, inspection.structuredContent);
    if (view === 'result') assert.equal(displayed.data, full.text);
    assert.ok(Buffer.byteLength(inspection.content[0].text) > 50 * 1024);
  }
  const continued = await extension.tools
    .get('subagent_continue')!
    .definition.execute(
      'large-continue',
      { session: full.sessionFile, prompt },
      undefined,
      undefined,
      ctx,
    );
  assert.ok(continued.content[0]?.type === 'text');
  const followup = JSON.parse(continued.content[0].text) as RunData;
  assert.deepEqual(followup, continued.structuredContent);
  assert.equal(followup.text, full.text);
  assert.ok(Buffer.byteLength(continued.content[0].text) > 50 * 1024);
  assert.ok(fs.readdirSync(sessions).every((file) => file.endsWith('.jsonl')));
});

test('large error results retain the full message and native identity in direct output', async (t) => {
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const inspect = extension.tools.get('subagent_inspect')!.definition;
  const session = '/' + 'x'.repeat(20000) + '.jsonl';
  const response = await inspect.execute(
    'oversized-path',
    { session },
    undefined,
    undefined,
    context(workspace, sessions),
  );
  assert.equal(response.isError, true);
  const full = response.structuredContent as unknown as {
    sessionFile: string;
    error: { message: string };
  };
  assert.equal(full.sessionFile, session);
  assert.ok(response.content[0]?.type === 'text');
  const shown = JSON.parse(response.content[0].text);
  assert.deepEqual(shown, full);
  assert.equal(shown.sessionFile, session);
  assert.equal(shown.error.message, full.error.message);
  assert.ok(Buffer.byteLength(response.content[0].text) > 12 * 1024);
});

function display(source: Extension | ToolRenderers, name: string, args: Record<string, unknown>) {
  const tool = 'tools' in source ? source.tools.get(name)!.definition : source;
  const component = new ToolExecutionComponent(
    name,
    'id',
    args,
    {},
    tool,
    { requestRender() {} } as TUI,
    process.cwd(),
  );
  component.markExecutionStarted();
  return (result: AgentToolResult<unknown>, partial = false, expanded = false, width = 120) => {
    component.updateResult(
      { content: result.content, details: result.details, isError: !!result.isError },
      partial,
    );
    component.setExpanded(expanded);
    const lines = component.render(width);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    return lines.map((line) => stripTerminalSequences(line).trimEnd()).join('\n');
  };
}

test('live rows time the displayed tool and distinguish native activity from UI ticks', (t) => {
  initTheme('dark');
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const stream = new PassThrough();
  const frames: RunProgress[] = [];
  observeProgress(stream, {}, (p) => frames.push(p));
  const send = (event: object) => stream.write(JSON.stringify(event) + '\n');
  const render = display({ renderResult } as ToolRenderers, 'subagent_start', {});
  const tick = () =>
    render({ content: [], details: { progress: frames.at(-1), elapsedMs: now } }, true);

  now = 6000;
  assert.doesNotMatch(tick(), /last event/);
  send({ type: 'turn_start' });
  now = 13000;
  assert.match(tick(), /Waiting for model · last event 0:07 ago/);
  send({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', delta: 'secret' },
  });
  assert.doesNotMatch(tick(), /last event|secret/);
  send({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash' });
  assert.doesNotMatch(tick(), /no updates/);
  now += 6000;
  assert.match(tick(), /0:19\s+bash · tool 0:06 · no updates yet/);
  send({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'fetch' });
  const before = frames.length;
  now += 4000;
  send({ type: 'tool_execution_update', toolCallId: 'b', partialResult: { content: 'secret' } });
  assert.equal(frames.length, before, 'tool updates do not trigger extra redraws');
  assert.match(tick(), /bash \+1 more · first tool 0:10 · no updates yet/);
  now += 2000;
  send({ type: 'tool_execution_end', toolCallId: 'a' });
  assert.match(tick(), /fetch · tool 0:06 · last update 0:02 ago/);
  now += 2000;
  assert.match(tick(), /fetch · tool 0:08 · last update 0:04 ago/);
  send({ type: 'tool_execution_end', toolCallId: 'b' });
  assert.doesNotMatch(tick(), /last update|no updates/);
  assert.doesNotMatch(JSON.stringify(frames), /secret|startedAt|updatedAt/);
  stream.end();
});

test('Pi renders live progress, compact and expanded results, errors and inspection without changing payloads', async (t) => {
  initTheme('dark');
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const ctx = context(workspace, sessions);
  const params = { name: 'review-🧭', prompt: '**Looks good**\n\n' + '界'.repeat(120) + 'END' };
  const render = display(extension, 'subagent_start', params);
  const partials: AgentToolResult<unknown>[] = [];
  const pending = extension.tools
    .get('subagent_start')!
    .definition.execute('id', params, undefined, (partial) => partials.push(partial), ctx);
  await until(() =>
    partials.some((p) => (p.details as ToolDetails).progress?.activity === 'read hello.txt'),
  );
  const reading = partials.find(
    (p) => (p.details as ToolDetails).progress?.activity === 'read hello.txt',
  )!;
  const live = render(reading, true);
  assert.match(live, /review-🧭/);
  assert.match(live, /read hello\.txt/);
  assert.match(live, /test\/parent · medium · 1 turn · 1 tool · 2 tokens/);
  assert.doesNotMatch(live, /Done|END|private reasoning/);
  render(reading, true, false, 24);
  const done = await pending;
  const writing = partials.find((p) => (p.details as ToolDetails).progress?.draft);
  assert.ok(writing);
  assert.match(render(writing, true), /last: read hello\.txt/);
  assert.match(render(writing, true, true), /stream-only draft/);
  assert.doesNotMatch(JSON.stringify(partials), /private reasoning/);
  assert.ok(partials.every((p) => !p.usage && !p.structuredContent));
  assert.doesNotMatch(JSON.stringify(done), /stream-only draft|private reasoning/);
  const collapsed = render(done);
  assert.match(collapsed, /✓ Done/);
  assert.match(collapsed, /2 turns · 1 tool · 11 tokens · \$0.015/);
  assert.match(collapsed, /to expand/);
  const status = collapsed.split('\n').find((line) => line.includes('✓ Done'))!;
  const split = render(done, false, false, visibleWidth(status) - 3);
  assert.match(split, /ctrl\+o\s*$/m);
  assert.doesNotMatch(split, /ctrl\+o to/);
  assert.doesNotMatch(collapsed, /END|sessionFile/);
  const expanded = render(done, false, true);
  assert.match(expanded, /Final: Looks good/);
  assert.match(expanded, /END/);
  assert.match(expanded, /\.jsonl/);
  render(done, false, true, 32);
  const session = (done.structuredContent as unknown as RunData).sessionFile;
  const followup = { session, prompt: 'follow up' };
  const updates: AgentToolResult<unknown>[] = [];
  const second = await extension.tools
    .get('subagent_continue')!
    .definition.execute('next', followup, undefined, (p) => updates.push(p), ctx);
  assert.equal((updates[0]!.details as ToolDetails).progress?.name, params.name);
  assert.match(
    display(extension, 'subagent_continue', followup)(second),
    /review-🧭.*2 turns · 1 tool · 11 tokens/,
  );
  const inspect = extension.tools.get('subagent_inspect')!.definition;
  const history = await inspect.execute(
    'inspect',
    { session, view: 'history' },
    undefined,
    undefined,
    ctx,
  );
  const inspectView = display(extension, 'subagent_inspect', { session, view: 'history' });
  assert.match(inspectView(history), /history entries/);
  assert.match(inspectView(history, false, true), /session_info/);
  const failure = await extension.tools
    .get('subagent_continue')!
    .definition.execute('bad', { session, prompt: 'provider-error' }, undefined, undefined, ctx);
  assert.match(render(failure), /✗ Failed[\s\S]*provider failed/);
  assert.match(render(failure, false, true), /\.jsonl/);
});

test('recorded child tool errors warn without invalidating answers or contaminating later calls', async (t) => {
  initTheme('dark');
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const ctx = context(workspace, sessions);
  const params = { name: 'retry', prompt: 'recovered', clean: true, tools: 'read' };
  const first = await extension.tools
    .get('subagent_start')!
    .definition.execute('retry', params, undefined, undefined, ctx);
  assert.ok(!first.isError);
  const data = first.structuredContent as unknown as { toolErrors: number; text: string };
  assert.equal(data.toolErrors, 1);
  assert.match(data.text, /Final: recovered/);
  const render = display(extension, 'subagent_start', params);
  assert.match(render(first), /⚠ 1 tool error/);
  assert.doesNotMatch(render(first), /✓ Done|✗ Failed/);
  assert.match(render(first, false, true), /clean: true · tools: read/);
  const next = { session: params.name, prompt: 'next' };
  const followup = await extension.tools
    .get('subagent_continue')!
    .definition.execute('followup', next, undefined, undefined, ctx);
  assert.ok(followup.content[0]?.type === 'text');
  const shown = JSON.parse(followup.content[0].text) as RunData;
  assert.deepEqual(shown, followup.structuredContent);
  assert.deepEqual(shown.settings, { clean: true, tools: 'read' });
  assert.equal(shown.toolErrors, 0);
  const result = display(extension, 'subagent_continue', next)(followup);
  assert.match(result, /✓ Done/);
  assert.doesNotMatch(result, /✓ Done.*retry/, 'the header already identifies this session');
});

test('nested codemode calls share a temporary widget; direct calls stay inline', async (t) => {
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const ctx = context(workspace, sessions);
  let widget: Component | undefined;
  ctx.mode = 'tui';
  const theme = { fg: (_color: string, value: string) => value };
  ctx.ui = {
    setWidget(
      _key: string,
      factory: ((tui: unknown, colors: typeof theme) => Component) | undefined,
    ) {
      widget = factory?.({ requestRender() {} }, theme);
    },
  } as unknown as ExtensionToolContext['ui'];
  const rows = () => widget?.render(80).map(stripTerminalSequences) ?? [];
  const update = async (id: string, parentToolCallId?: string) => {
    for (const handler of extension.handlers.get('tool_execution_update') ?? []) {
      await handler(
        {
          type: 'tool_execution_update',
          toolCallId: id,
          parentToolCallId,
          toolName: 'subagent_start',
          args: {},
          partialResult: {
            details: {
              elapsedMs: 62000,
              progress: { name: id, activity: 'read hello.txt', toolCalls: 2, activeTools: 1 },
            },
          },
        },
        ctx,
      );
    }
  };
  await update('direct');
  assert.deepEqual(rows(), []);
  await update('alpha', 'codemode');
  await update('beta', 'codemode');
  assert.equal(rows().length, 2);
  assert.match(rows()[0]!, /alpha.*1:02.*read hello/);
  for (const handler of extension.handlers.get('tool_execution_end') ?? []) {
    await handler(
      {
        type: 'tool_execution_end',
        toolCallId: 'alpha',
        parentToolCallId: 'codemode',
        toolName: 'subagent_start',
        result: {},
        isError: true,
      },
      ctx,
    );
  }
  assert.equal(rows().length, 1);
  assert.match(rows()[0]!, /beta/);
  for (const handler of extension.handlers.get('session_shutdown') ?? [])
    await handler({ type: 'session_shutdown', reason: 'quit' }, ctx);
  assert.equal(widget, undefined);
});
