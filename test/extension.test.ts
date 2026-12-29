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
import { readSession, resolveSession } from '../src/core.ts';
import { discover, retrieve, type InspectionSummary } from '../src/inspection.ts';
import { observeProgress, type RunProgress } from '../src/progress.ts';
import { renderResult, type ToolDetails } from '../src/tui.ts';
import { fixture, until } from './helpers.ts';

interface RunData {
  run: string;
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
    assert.ok(a.run && b.run && a.run !== b.run);
    const old = await call('subagent_inspect', {
      session: a.sessionFile,
      run: a.run,
      view: 'result',
    });
    assert.equal((old.structuredContent as unknown as { data: string }).data, a.text);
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
    assert.ok(Buffer.byteLength(inspection.content[0].text) < 4 * 1024);
    assert.match((inspectionResult.data as InspectionSummary).lastAssistant!.text, /\[truncated\]/);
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

function inspector(extension: Extension, ctx: ExtensionToolContext, session: string) {
  const tool = extension.tools.get('subagent_inspect')!.definition;
  return async <T>(view?: string, offset?: number, limit?: number) => {
    const response = await tool.execute(
      'inspect',
      { session, view, offset, limit },
      undefined,
      undefined,
      ctx,
    );
    assert.ok(!response.isError);
    assert.ok(response.content[0]?.type === 'text');
    assert.ok(Buffer.byteLength(response.content[0].text) <= 50 * 1024);
    const shown = JSON.parse(response.content[0].text) as {
      data: T;
      total?: number;
      nextOffset?: number;
    };
    assert.deepEqual(response.structuredContent, shown);
    assert.deepEqual(response.details, { sessionFile: session });
    return shown;
  };
}

test('large Unicode answers stay intact; bounded inspection pages reconstruct them exactly', async (t) => {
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
  const page = inspector(extension, ctx, full.sessionFile);
  assert.match(
    (await page<InspectionSummary>('summary')).data.lastAssistant!.text,
    /\[truncated\]/,
  );
  const history = await page<{ omitted?: string }[]>('history');
  assert.match(history.data.at(-1)!.omitted!, /sessionFile/);
  assert.equal(history.data.length, history.total);
  let answer = '';
  let offset = 0;
  for (;;) {
    const chunk = await page<string>('result', offset);
    assert.doesNotMatch(chunk.data, /[\uD800-\uDFFF]/u);
    answer += chunk.data;
    if (chunk.nextOffset === undefined) break;
    assert.ok(chunk.nextOffset > offset);
    offset = chunk.nextOffset;
  }
  assert.ok(offset > 0);
  assert.equal(answer, full.text);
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

test('only explicit image refs retrieve native screenshots; discovery and history remain bounded', async (t) => {
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const ctx = context(workspace, sessions);
  const session = path.join(temp, 'visual.jsonl');
  const png = Buffer.alloc(333000, 42);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png);
  png.writeUInt32BE(1440, 16);
  png.writeUInt32BE(935, 20);
  const image = { type: 'image', mimeType: 'image/png', data: png.toString('base64') };
  const entries: object[] = [{ type: 'session', version: 3, id: 'visual', cwd: workspace }];
  const message = (message: object) => {
    const id = entries.length;
    entries.push({
      type: 'message',
      id: `${id}`,
      parentId: id === 1 ? null : `${id - 1}`,
      message,
    });
  };
  message({ role: 'user', content: [image] });
  for (let i = 0; i < 11; i++) {
    const call = {
      type: 'toolCall',
      name: 'read',
      id: `read-${i}`,
      arguments: { path: 'screen.png', attachment: i === 0 ? image : undefined },
      thoughtSignature: 'opaque',
    };
    message({ role: 'assistant', content: [call] });
    message({
      role: 'toolResult',
      toolName: 'read',
      toolCallId: call.id,
      durationMs: 12,
      isError: false,
      content: [{ type: 'text', text: 'Read image' }, image],
      details: i === 0 ? { nested: [image] } : undefined,
    });
  }
  message({
    role: 'assistant',
    stopReason: 'stop',
    content: [
      { type: 'thinking', thinking: 'private reasoning', thinkingSignature: 'opaque' },
      { type: 'text', text: 'Canvas visible', textSignature: 'opaque' },
    ],
  });
  fs.writeFileSync(session, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const inspect = inspector(extension, ctx, session);
  const summary = (await inspect<InspectionSummary>()).data;
  assert.deepEqual(summary.totals, {
    entries: entries.length,
    sizeBytes: fs.statSync(session).size - entries.length,
    estimatedTokens: Object.values(summary.content).reduce((n, s) => n + s.estimatedTokens, 0),
    toolCalls: 11,
    toolResults: 11,
    toolErrors: 0,
    images: 12,
  });
  assert.equal(summary.lastAssistant?.text, 'Canvas visible');
  assert.equal(summary.content.image.sizeBytes, 333000 * 12); // user image plus 11 tool results
  assert.ok(
    summary.recent.some((r) => r.source === 'arguments' && r.preview.includes('screen.png')),
  );
  const first = summary.recent.find((r) => r.type === 'image')!;
  assert.equal(first.durationMs, 12);
  assert.equal(first.sourcePath, 'screen.png');
  assert.equal(first.sizeBytes, 333000);
  assert.equal(first.entrySizeBytes, Buffer.byteLength(JSON.stringify(entries[first.offset])));
  assert.equal(first.estimatedTokens, 1200);
  assert.equal(first.width, 1440);
  assert.equal(first.height, 935);
  const tool = extension.tools.get('subagent_inspect')!.definition;
  const fetch = (args: object) =>
    tool.execute('fetch', { session, ...args }, undefined, undefined, ctx);
  const args = await fetch({ ref: first.callRef });
  assert.deepEqual((args.structuredContent as unknown as { data: unknown }).data, {
    path: 'screen.png',
  });
  const explicit = await fetch({ ref: first.ref });
  assert.ok(!explicit.isError);
  assert.equal(explicit.content.length, 2);
  assert.deepEqual(explicit.content[1], image);
  assert.ok(
    !JSON.stringify([explicit.content[0], explicit.details]).includes(image.data.slice(80, 150)),
  );
  assert.deepEqual((explicit.structuredContent as unknown as { image: unknown }).image, image);
  const index = await fetch({ filter: 'images', limit: 1 });
  const indexData = index.structuredContent as unknown as {
    data: InspectionSummary;
    total: number;
    nextOffset: number;
  };
  assert.equal(indexData.data.recent.length, 1);
  assert.equal(indexData.data.recent[0]!.ref, first.ref);
  assert.equal(indexData.data.recent[0]!.sourcePath, 'screen.png');
  assert.equal(indexData.nextOffset, 1);
  assert.equal(indexData.total, 12);
  assert.equal(index.content.length, 1);
  const note = summary.recent.find((r) => r.offset === first.offset && r.type === 'text')!;
  assert.notEqual(note.ref, first.ref);
  assert.equal(note.sourcePath, undefined);
  const readNote = await fetch({ ref: note.ref });
  assert.equal(readNote.content.length, 1);
  assert.equal((readNote.structuredContent as unknown as { data: string }).data, 'Read image');
  for (const args of [
    { ref: 'missing' },
    { ref: '../screen.png' },
    { ref: first.ref, view: 'history' },
    { ref: first.ref, offset: 1 },
    { ref: `${entries.length - 1}:0` },
  ]) {
    const bad = await fetch(args);
    assert.equal(bad.isError, true);
    assert.equal(bad.content.length, 1);
  }
  const selected = await inspect<
    { message: { toolCallId: string; content: { omitted?: boolean }[] } }[]
  >('history', first.offset, 1);
  assert.equal(selected.data.length, 1);
  assert.equal(selected.data[0]!.message.toolCallId, 'read-10');
  assert.equal(selected.data[0]!.message.content[1]!.omitted, true);
  assert.equal(selected.nextOffset, first.offset + 1);
  const history = await inspect<unknown[]>('history');
  assert.equal(history.data.length, entries.length);
  for (const payload of [summary, history, selected]) {
    const serialized = JSON.stringify(payload);
    assert.ok(Buffer.byteLength(serialized) < 16 * 1024);
    assert.ok(!serialized.includes(image.data.slice(0, 64)));
    assert.doesNotMatch(serialized, /private reasoning|opaque/);
  }
  assert.equal((await inspect('result')).data, 'Canvas visible');
  assert.ok(JSON.stringify(readSession(session).entries[1]).includes(image.data));
});

test('image discovery links parallel reads by call ID and budgets paths before paging', (t) => {
  const { workspace, temp } = fixture(t);
  const session = path.join(temp, 'parallel.jsonl');
  const calls = Array.from({ length: 48 }, (_, i) => ({
    type: 'toolCall',
    name: i === 0 ? 'render' : 'read',
    id: `call-${i}`,
    arguments: { path: '📷/'.repeat(100) + `capture-${i}.png` },
  }));
  const entries = [
    { type: 'session', version: 3, id: 'parallel', cwd: workspace },
    {
      type: 'message',
      id: 'calls',
      parentId: null,
      message: { role: 'assistant', content: calls },
    },
    ...calls.toReversed().map((call, i) => ({
      type: 'message',
      id: `result-${i}`,
      parentId: i ? `result-${i - 1}` : 'calls',
      message: {
        role: 'toolResult',
        toolName: call.name,
        toolCallId: call.id,
        isError: false,
        content: [{ type: 'image', mimeType: 'image/png', data: 'YWFh' }],
      },
    })),
  ];
  fs.writeFileSync(session, entries.map((e) => JSON.stringify(e)).join('\n'));
  const snapshot = readSession(session);
  let seen = 0;
  for (;;) {
    const { data, total, nextOffset } = discover(snapshot, { filter: 'images', offset: seen });
    assert.equal(total, calls.length);
    assert.ok(Buffer.byteLength(JSON.stringify(data.recent)) <= 12 * 1024);
    assert.ok(data.recent.length > 0 && data.recent.length < total);
    for (const row of data.recent) {
      const call = calls[seen++]!;
      assert.deepEqual(retrieve(snapshot, row.callRef!).page.data, call.arguments);
      if (call.name !== 'read') assert.equal(row.sourcePath, undefined);
      else {
        assert.ok(row.sourcePath);
        assert.ok(row.sourcePath.startsWith('…') && row.sourcePath.length <= 120);
        assert.ok(row.sourcePath.endsWith(`capture-${seen - 1}.png`));
        assert.doesNotMatch(row.sourcePath, /[\uD800-\uDFFF]/u);
      }
    }
    if (nextOffset === undefined) break;
    assert.equal(nextOffset, seen);
  }
  assert.equal(seen, calls.length);
});

test('long inspections keep recent previews, count the active branch and page all entries', async (t) => {
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const ctx = context(workspace, sessions);
  const session = path.join(temp, 'many.jsonl');
  const entries = [
    { type: 'session', version: 3, id: 'many', cwd: workspace },
    ...Array.from({ length: 101 }, (_, i) => ({
      type: 'message',
      id: `${i}`,
      parentId: i === 0 ? null : `${i === 100 ? 98 : i - 1}`,
      message: {
        role: 'toolResult',
        toolName: 'bash',
        toolCallId: `call-${i}`,
        isError: i === 0 || i === 99,
        details: i === 0 ? {} : undefined, // Pi includes empty details alongside read failures.
        content: [{ type: 'text', text: `output-${i} ` + '界\u0001'.repeat(500) }],
      },
    })),
  ];
  fs.writeFileSync(session, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const inspect = inspector(extension, ctx, session);
  const { data } = await inspect<InspectionSummary>();
  assert.equal(data.totals.toolResults, 100);
  assert.equal(data.totals.toolErrors, 1);
  assert.equal(data.truncated, true);
  assert.ok(data.recent.length < data.totals.toolResults);
  assert.equal(data.recent[0]!.offset, 101);
  assert.match(data.recent[0]!.preview, /^output-100 .*\[truncated\]/);
  assert.equal(data.recent[1]!.ref, '98');
  const rows = [...data.recent];
  while (rows.length < 100) {
    const older = await inspect<InspectionSummary>('summary', rows.length);
    assert.ok(older.data.recent.length > 0);
    rows.push(...older.data.recent);
  }
  assert.equal(new Set(rows.map((r) => r.ref)).size, 100);
  const ids: string[] = [];
  for (;;) {
    const page = await inspect<{ id: string }[]>('history', ids.length);
    assert.ok(page.data.length > 0 && page.data.length < entries.length);
    ids.push(...page.data.map((e) => e.id));
    if (page.nextOffset === undefined) break;
    assert.equal(page.nextOffset, ids.length);
  }
  assert.deepEqual(
    ids,
    entries.map((entry) => entry.id),
  );
  initTheme('dark');
  const tool = extension.tools.get('subagent_inspect')!.definition;
  const response = await tool.execute('inspect', { session }, undefined, undefined, ctx);
  const errors = await tool.execute(
    'inspect',
    { session, filter: 'errors', limit: 1 },
    undefined,
    undefined,
    ctx,
  );
  const failed = errors.structuredContent as unknown as { data: InspectionSummary; total: number };
  assert.equal(failed.total, 1);
  assert.equal(failed.data.recent[0]!.ref, '0');
  assert.equal(failed.data.recent[0]!.status, 'error');
  assert.match(failed.data.recent[0]!.preview, /^output-0 /);
  assert.equal(failed.data.content.json.blocks, 0);
  const original = await inspect<{ message: { details: unknown } }[]>('history', 1, 1);
  assert.deepEqual(original.data[0]!.message.details, {});
  assert.deepEqual(retrieve(readSession(session), '0:details').page.data, {});
  assert.match(
    display(extension, 'subagent_inspect', { session })(response),
    /100 results · recent previews only/,
  );
});

test('saved runs isolate discovery and refs; a ref returns only its arguments, text or JSON', async (t) => {
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const ctx = context(workspace, sessions);
  const call = async (name: string, params: Record<string, unknown>) => {
    const response = await extension.tools
      .get(name)!
      .definition.execute('id', params, undefined, undefined, ctx);
    assert.ok(response.content[0]?.type === 'text');
    assert.deepEqual(response.structuredContent, JSON.parse(response.content[0].text));
    return response;
  };
  const first = (
    await call('subagent_start', {
      name: 'two-runs',
      prompt: 'recovered',
      clean: true,
      tools: 'read',
    })
  ).structuredContent as unknown as RunData;
  const session = first.sessionFile;
  const inspect = async (params: Record<string, unknown>) => {
    const response = await call('subagent_inspect', { session, ...params });
    assert.ok(!response.isError);
    return response.structuredContent as unknown as { data: InspectionSummary; total: number };
  };
  const before = await inspect({ run: first.run });
  const second = (await call('subagent_continue', { session, prompt: 'second', tools: 'read,ls' }))
    .structuredContent as unknown as RunData;
  assert.deepEqual(await inspect({ run: first.run }), before);
  const after = await inspect({ run: second.run, filter: 'read' });
  assert.equal(after.total, 2);
  assert.equal(after.data.settings?.tools, 'read,ls');
  assert.equal(after.data.totals.toolErrors, 0);
  assert.equal(before.data.totals.toolErrors, 1);
  assert.equal((await inspect({})).data.totals.toolResults, 2);
  const args = after.data.recent.find((r) => r.source === 'arguments')!;
  const output = after.data.recent.find((r) => r.source === 'output')!;
  assert.equal(output.callRef, args.ref);
  assert.deepEqual((await inspect({ ref: args.ref })).data, { path: 'hello.txt' });
  assert.equal((await inspect({ ref: output.ref })).data, 'hello');
  assert.equal((await inspect({ ref: output.ref, offset: 1, limit: 2 })).data, 'el');
  assert.equal(
    (await call('subagent_inspect', { session, ref: output.ref, run: first.run })).isError,
    true,
  );
  assert.equal((await call('subagent_inspect', { session, run: 'invalid' })).isError, true);
});

test('mixed entries expose separate refs; paged structured details retain diffs but not nested pixels', async (t) => {
  const { workspace, sessions, temp } = fixture(t);
  const extension = await load(
    fileURLToPath(new URL('../src/extension.ts', import.meta.url)),
    workspace,
    path.join(temp, 'agent'),
  );
  const ctx = context(workspace, sessions);
  const tool = extension.tools.get('subagent_inspect')!.definition;
  const session = path.join(temp, 'details.jsonl');
  const a = { type: 'image', mimeType: 'image/png', data: 'YWFh' };
  const b = { ...a, data: 'YmJi' };
  const diff = '界😀\n'.repeat(25000);
  const entries = [
    { type: 'session', version: 3, id: 'structured', cwd: workspace },
    {
      type: 'message',
      id: 'edit',
      parentId: null,
      message: {
        role: 'toolResult',
        toolName: 'edit',
        isError: false,
        toolCallId: 'c',
        content: [a, { type: 'text', text: 'saved' }, b],
        details: { diff, fullOutputPath: 'example.txt', nested: a },
        structuredContent: { success: true },
      },
    },
  ];
  fs.writeFileSync(session, entries.map((e) => JSON.stringify(e)).join('\r\n') + '\r\n');
  const call = async (args: object) => {
    const r = await tool.execute('inspect', { session, ...args }, undefined, undefined, ctx);
    assert.ok(!r.isError && r.content[0]?.type === 'text');
    assert.ok(Buffer.byteLength(r.content[0].text) <= 50 * 1024);
    assert.doesNotMatch(r.content[0].text, /YWFh|YmJi/);
    return r;
  };
  const index = (await call({})).structuredContent as unknown as { data: InspectionSummary };
  const rows = index.data.recent;
  assert.equal(rows.length, 5);
  assert.equal(new Set(rows.map((r) => r.ref)).size, 5);
  const images = rows.filter((r) => r.type === 'image');
  assert.deepEqual((await call({ ref: images[0]!.ref })).content[1], b);
  assert.deepEqual((await call({ ref: images[1]!.ref })).content[1], a);
  const json = await call({ ref: rows.find((r) => r.source === 'structured')!.ref });
  assert.deepEqual((json.structuredContent as unknown as { data: unknown }).data, {
    success: true,
  });
  const details = rows.find((r) => r.source === 'details')!;
  assert.equal(details.entrySizeBytes, Buffer.byteLength(JSON.stringify(entries[1])));
  let text = '';
  let offset = 0;
  for (;;) {
    const result = await call({ ref: details.ref, offset });
    const page = result.structuredContent as unknown as {
      type: string;
      data: string;
      nextOffset?: number;
    };
    assert.equal(page.type, 'json-text');
    text += page.data;
    if (page.nextOffset === undefined) break;
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.equal(JSON.parse(text).diff, diff);
  assert.equal(JSON.parse(text).nested.omitted, true);
  assert.equal(JSON.parse(text).fullOutputPath, 'example.txt');
});

test('inspection errors keep native identity when they fit and never exceed the byte limit', async (t) => {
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
  const enormous = await inspect.execute(
    'huge-path',
    { session: session.repeat(5) },
    undefined,
    undefined,
    context(workspace, sessions),
  );
  assert.equal(enormous.isError, true);
  assert.ok(enormous.content[0]?.type === 'text');
  assert.ok(Buffer.byteLength(enormous.content[0].text) <= 50 * 1024);
  assert.deepEqual(JSON.parse(enormous.content[0].text), enormous.structuredContent);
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
