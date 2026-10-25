import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DefaultResourceLoader,
  SettingsManager,
  type Extension,
  type ExtensionToolContext,
} from '@earendil-works/pi-coding-agent';
import { resolveSession } from '../src/core.ts';
import { fixture, until } from './helpers.ts';

interface RunData {
  name: string | null;
  sessionId: string;
  sessionFile: string;
  model: string | null;
  thinking: string | null;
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
  const first = start.execute(
    'abort',
    { name: 'abort-tool', prompt: 'wait' },
    controller.signal,
    undefined,
    ctx,
  );
  // Native error results retain structured data instead of rejecting it away.
  await until(() => {
    try {
      return Boolean(resolveSession('abort-tool', { sessionDir: sessions }));
    } catch {
      return false;
    }
  });
  controller.abort(new Error('cancelled by tool signal'));
  const cancelled = await first;
  assert.equal(cancelled.isError, true);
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
