import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  start,
  continueSession,
  readSession,
  result,
  resolveSession,
  inspectSession,
  failureResult,
  SubagentError,
  type RunResult,
} from '../src/core.ts';
import { fixture, until } from './helpers.ts';

const script = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

test('blocking parallel sessions, continuation, settings, native history, no sidecars', async (t) => {
  const { temp, sessions, workspace } = fixture(t);
  const launch = (name: string, prompt = name) =>
    start({
      name,
      prompt,
      cwd: workspace,
      sessionDir: sessions,
      model: 'test/model',
      thinking: 'high',
    });
  const [a, b] = await Promise.all([launch('alpha'), launch('beta')]);
  assert.notEqual(a.sessionId, b.sessionId);
  assert.notEqual(a.sessionFile, b.sessionFile);
  assert.equal(a.text, 'Final: alpha 😀\u2028\u2029');
  assert.equal(b.text, 'Final: beta 😀\u2028\u2029');
  assert.equal(inspectSession(a.sessionFile).lastAssistant?.stopReason, 'stop');
  const spans = [a, b].map((handle) => {
    const entries = readSession(handle.sessionFile).entries;
    return [
      Date.parse(entries.find((e) => e.type === 'message' && e.message.role === 'user')!.timestamp),
      Date.parse(entries.at(-1)!.timestamp),
    ];
  });
  assert.ok(Math.max(...spans.map((s) => s[0]!)) < Math.min(...spans.map((s) => s[1]!)));
  assert.equal(a.model, 'test/model');
  assert.equal(a.thinking, 'high');
  assert.equal(a.usage.input, 4);
  assert.equal(a.usage.output, 7);
  assert.equal(a.usage.cost.total, 0.015);
  assert.equal(resolveSession('alpha', { sessionDir: sessions }), a.sessionFile);
  assert.equal(resolveSession(a.sessionId, { sessionDir: sessions }), a.sessionFile);

  const continued = await continueSession(a.sessionFile, { prompt: 'follow-up' });
  assert.equal(continued.sessionId, a.sessionId);
  assert.equal(continued.sessionFile, a.sessionFile);
  assert.equal(continued.text, 'Final: follow-up 😀\u2028\u2029');
  assert.equal(continued.model, 'test/model');
  assert.equal(continued.thinking, 'high');
  assert.deepEqual(continued.usage, a.usage); // Delta only: do not bill old history again.
  const history = readSession(a.sessionFile);
  assert.equal(history.cwd, fs.realpathSync(workspace));
  assert.deepEqual(
    history.messages.filter((m) => m.role === 'user').map((m) => m.content),
    ['alpha', 'follow-up'],
  );
  assert.equal(history.messages.filter((m) => m.role === 'toolResult').length, 2);
  const override = await continueSession('alpha', {
    sessionDir: sessions,
    prompt: 'override',
    model: 'test/other',
    thinking: 'low',
  });
  assert.equal(override.model, 'test/other');
  assert.equal(override.thinking, 'low');
  await assert.rejects(continueSession(a.sessionFile, { prompt: 'handled' }), /previous answer/);
  await assert.rejects(
    continueSession(a.sessionFile, { prompt: 'x', cwd: temp }),
    /Session belongs/,
  );
  assert.ok(fs.readdirSync(sessions).every((file) => file.endsWith('.jsonl')));
  assert.deepEqual(fs.readdirSync(temp).sort(), ['pi', 'sessions', 'workspace']);
});

test('native settings follow the active branch and are applied to actual child argv', async (t) => {
  const { sessions } = fixture(t);
  const first = await start({
    name: 'limited',
    prompt: 'first',
    sessionDir: sessions,
    tools: 'read,ls',
    clean: true,
  });
  const file = first.sessionFile;
  const original = readSession(file);
  const lastArgs = () => {
    const user = readSession(file).entries.findLast(
      (e) => e.type === 'message' && e.message.role === 'user',
    );
    return (user as unknown as { args: string[] }).args;
  };
  assert.deepEqual(first.settings, { tools: 'read,ls', clean: true });
  assert.deepEqual(inspectSession(file).settings, first.settings);
  const followup = await continueSession('limited', { sessionDir: sessions, prompt: 'continue' });
  assert.deepEqual(followup.settings, first.settings);
  const args = lastArgs();
  assert.equal(args[args.indexOf('--tools') + 1], 'read,ls');
  for (const flag of ['--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates']) {
    assert.ok(args.includes(flag));
  }
  assert.ok(!args.includes('-e'), 'unchanged settings need no recorder');
  assert.equal(readSession(file).entries.filter((e) => e.type === 'custom').length, 1);

  const changed = await continueSession(file, { prompt: 'narrow', tools: 'read' });
  assert.deepEqual(changed.settings, { tools: 'read', clean: true });
  const reset = JSON.parse(
    execFileSync(
      process.execPath,
      [script, 'continue', file, '--no-clean', '--use-pi-tools', '--', 'reset'],
      { encoding: 'utf8' },
    ),
  );
  assert.deepEqual(reset.settings, { tools: null, clean: false });
  await continueSession(file, { prompt: 'after CLI reset' });
  assert.ok(!lastArgs().includes('--no-extensions'));
  assert.ok(!lastArgs().includes('--tools'));
  // A parent returning to an earlier branch must not inherit the intervening reset.
  fs.appendFileSync(
    file,
    JSON.stringify({
      type: 'session_info',
      name: 'fork',
      id: 'fork',
      parentId: original.entries.at(-1)!.id,
    }) + '\n',
  );
  assert.deepEqual((await continueSession(file, { prompt: 'forked' })).settings, first.settings);
  assert.ok(lastArgs().includes('--no-extensions'));
  assert.equal(result(file, { run: changed.run }), changed.text);
  assert.deepEqual(inspectSession(file, { run: changed.run }).settings, changed.settings);
  assert.equal(inspectSession(file, { run: followup.run }).totals.toolResults, 1);
});

test('unknown, missing or invalid settings cannot silently revert to normal Pi tools', async (t) => {
  const { sessions } = fixture(t);
  await assert.rejects(
    start({ name: 'empty', prompt: 'blank', tools: ' , ', sessionDir: sessions }),
    /nonempty/,
  );
  await assert.rejects(
    start({ name: 'legacy', prompt: 'missing-settings', sessionDir: sessions }),
    /did not persist/,
  );
  const file = resolveSession('legacy', { sessionDir: sessions });
  assert.equal(inspectSession(file).settings, null);
  const size = fs.statSync(file).size;
  await assert.rejects(
    continueSession(file, { prompt: 'untracked', clean: true }),
    /both tools and clean/,
  );
  assert.equal(fs.statSync(file).size, size);
  const adopted = await continueSession(file, { prompt: 'adopt', clean: true, tools: 'read' });
  assert.deepEqual(adopted.settings, { clean: true, tools: 'read' });
  const last = readSession(file).entries.at(-1)!;
  fs.appendFileSync(
    file,
    JSON.stringify({
      type: 'custom',
      customType: 'pi-subagents-settings',
      data: { clean: false },
      id: 'bad',
      parentId: last.id,
    }) + '\n',
  );
  await assert.rejects(continueSession(file, { prompt: 'invalid' }), /Expected clean/);
});

test('provider, truncated, interrupted, startup, and process failures are not successful answers', async (t) => {
  const { sessions } = fixture(t);
  for (const prompt of [
    'provider-error',
    'length',
    'interrupted',
    'startup-error',
    'post-response-error',
  ]) {
    await assert.rejects(
      start({ name: prompt, prompt, sessionDir: sessions }),
      prompt === 'provider-error'
        ? /provider failed/
        : prompt === 'startup-error'
          ? /bad credentials/
          : prompt === 'post-response-error'
            ? /exit 7.*shutdown failed/
            : /No final/,
    );
  }
  // @ts-expect-error Exercise runtime validation for callers outside TypeScript.
  await assert.rejects(start({ name: 'bad', prompt: 'x', thinking: 'bogus' }), /Invalid thinking/);
  process.env.PI_SUBAGENT_PI = path.join(sessions, 'missing-executable');
  await assert.rejects(start({ name: 'missing', prompt: 'x' }), /ENOENT/);
});

test('compiled CLI uses the same blocking core, supports continuation and text-only output', (t) => {
  const { workspace, sessions } = fixture(t);
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10000 });
  const cli = JSON.parse(
    run(
      'start',
      'cli',
      '--cwd',
      workspace,
      '--session-dir',
      sessions,
      '--model',
      'test/cli',
      '--thinking',
      'low',
      '--',
      'cli',
    ),
  ) as RunResult;
  assert.equal(cli.text, 'Final: cli 😀\u2028\u2029');
  const followup = JSON.parse(
    run('continue', cli.sessionFile, '--thinking', 'medium', '--', 'CLI follow-up'),
  ) as RunResult;
  assert.equal(followup.sessionId, cli.sessionId);
  assert.equal(followup.thinking, 'medium');
  assert.equal(
    run('continue', 'cli', '--session-dir', sessions, '--text', '--', 'text-only'),
    'Final: text-only 😀\u2028\u2029',
  );
  assert.equal(run('result', cli.sessionFile), 'Final: text-only 😀\u2028\u2029');
  assert.ok(JSON.parse(run('inspect', cli.sessionFile)).toolCalls.length > 0);
  assert.ok(JSON.parse(run('history', cli.sessionFile)).length > 0);
  assert.equal(spawnSync(process.execPath, [script, 'continue', cli.sessionFile]).status, 1);
  assert.equal(spawnSync(process.execPath, [script, 'nonsense']).status, 1);
  assert.equal(
    spawnSync(process.execPath, [script, 'start', 'x', '--thinking', 'bogus', '--', 'x']).status,
    1,
  );
  assert.match(run('--help'), /Never run two writers/);
});

test('branch traversal, ambiguous names, missing sessions, and partial live appends', async (t) => {
  const { sessions } = fixture(t);
  const a = await start({ name: 'same', prompt: 'one', sessionDir: sessions });
  await start({ name: 'same', prompt: 'two', sessionDir: sessions });
  assert.throws(() => resolveSession('same', { sessionDir: sessions }), /Ambiguous/);
  assert.throws(() => resolveSession('missing', { sessionDir: sessions }), /No session/);
  const entries = readSession(a.sessionFile).entries;
  fs.appendFileSync(
    a.sessionFile,
    JSON.stringify({
      type: 'message',
      id: 'branch-user',
      parentId: entries.find((e) => e.type === 'message' && e.message.role === 'user')!.id,
      message: { role: 'user', content: 'alternative' },
    }) + '\n',
  );
  assert.throws(() => result(a.sessionFile), /No final/);
  fs.appendFileSync(a.sessionFile, '{"type":');
  assert.doesNotThrow(() => readSession(a.sessionFile));
});

test('abort waits for child exit, including forced termination of an uncooperative child', async (t) => {
  const { sessions } = fixture(t);
  for (const prompt of ['wait', 'wait-stubborn']) {
    const controller = new AbortController();
    const pending = start({
      name: prompt,
      prompt,
      sessionDir: sessions,
      signal: controller.signal,
    });
    const rejected = assert.rejects(pending, /cancelled/);
    await until(() => {
      try {
        return Boolean(resolveSession(prompt, { sessionDir: sessions }));
      } catch {
        return false;
      }
    });
    const session = readSession(prompt, { sessionDir: sessions });
    const header = session.entries[0] as unknown as { pid: number };
    controller.abort(new Error('cancelled'));
    await rejected;
    assert.throws(() => process.kill(header.pid, 0), /ESRCH/);
  }
  const controller = new AbortController();
  controller.abort(new Error('already cancelled'));
  await assert.rejects(
    start({ name: 'never', prompt: 'x', signal: controller.signal }),
    /already cancelled/,
  );
});

test('structured failures retain known native identity for process, provider, and continuation errors', async (t) => {
  const { sessions } = fixture(t);
  for (const prompt of [
    'provider-error',
    'length',
    'interrupted',
    'post-response-error',
    'startup-error',
  ]) {
    await assert.rejects(start({ name: prompt, prompt, sessionDir: sessions }), (error) => {
      assert.ok(error instanceof SubagentError);
      const failure = failureResult(error);
      assert.equal(failure.name, prompt);
      assert.ok(failure.sessionId);
      if (prompt === 'startup-error') assert.equal(failure.sessionFile, null);
      else {
        assert.equal(failure.sessionFile, resolveSession(prompt, { sessionDir: sessions }));
        assert.equal(readSession(failure.sessionFile!).sessionId, failure.sessionId);
      }
      assert.ok(failure.error.message);
      return true;
    });
  }
  const child = await start({ name: 'followup-error', prompt: 'hello', sessionDir: sessions });
  await assert.rejects(continueSession(child.sessionFile, { prompt: 'handled' }), (error) => {
    assert.equal(failureResult(error).sessionFile, child.sessionFile);
    assert.equal(failureResult(error).sessionId, child.sessionId);
    return true;
  });
});

test('CLI errors are JSON on stderr, reject missing flag values, and preserve session identity', (t) => {
  const { sessions } = fixture(t);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10000 });
  for (const flag of ['--cwd', '--session-dir', '--model', '--thinking', '--tools']) {
    const output = run('start', 'bad-arguments', flag, '--clean', '--', 'hello');
    assert.equal(output.status, 1);
    assert.equal(output.stdout, '');
    const failure = JSON.parse(output.stderr);
    assert.match(failure.error.message, /missing value/);
    assert.equal(failure.sessionFile, null);
    assert.equal(fs.existsSync(sessions), false);
  }
  for (const command of ['start', 'continue', 'inspect']) {
    for (const flag of ['--clean', '--model', '--cwd', '--text']) {
      const missingRef = run(command, flag, '--session-dir', sessions, '--', 'hello');
      assert.equal(missingRef.status, 1);
      assert.equal(missingRef.stdout, '');
      assert.match(JSON.parse(missingRef.stderr).error.message, /Missing (name|session)/);
      assert.equal(fs.existsSync(sessions), false);
    }
  }
  const output = run(
    'start',
    'cli-failure',
    '--session-dir',
    sessions,
    '--text',
    '--',
    'provider-error',
  );
  assert.equal(output.status, 1);
  assert.equal(output.stdout, '');
  const failure = JSON.parse(output.stderr);
  assert.match(failure.error.message, /provider failed/);
  assert.equal(failure.sessionFile, resolveSession('cli-failure', { sessionDir: sessions }));
  assert.equal(failure.sessionId, readSession(failure.sessionFile).sessionId);
});

test('CLI leaves full large output intact for the calling bash tool to manage', (t) => {
  const { sessions } = fixture(t);
  const prompt = 'x'.repeat(60000);
  const output = execFileSync(
    process.execPath,
    [script, 'start', 'large-cli', '--session-dir', sessions, '--', prompt],
    { encoding: 'utf8', timeout: 10000 },
  );
  const completed = JSON.parse(output) as RunResult;
  assert.equal(completed.text, `Final: ${prompt} 😀\u2028\u2029`);
  assert.equal(result(completed.sessionFile), completed.text);
  assert.ok(Buffer.byteLength(output) > 50 * 1024);
  assert.ok(fs.readdirSync(sessions).every((file) => file.endsWith('.jsonl')));
});
