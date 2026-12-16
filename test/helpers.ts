import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

/** A tiny fake Pi: writes only native-style JSONL, with delays to test blocking. */
export function fixture(t: TestContext) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagents-test-'));
  const sessions = path.join(temp, 'sessions');
  const workspace = path.join(temp, 'workspace');
  fs.mkdirSync(workspace);
  const fake = path.join(temp, 'pi');
  const previous = process.env.PI_SUBAGENT_PI;
  process.env.PI_SUBAGENT_PI = fake;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_SUBAGENT_PI;
    else process.env.PI_SUBAGENT_PI = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  fs.writeFileSync(
    fake,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const arg = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const event = value => { if (arg('--mode') === 'json') console.log(JSON.stringify(value)); };
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', s => prompt += s);
process.stdin.on('end', async () => {
  if (prompt === 'startup-error') { console.error('bad credentials'); process.exit(2); }
  if (prompt === 'wait-stubborn') process.on('SIGTERM', () => {});
  const resumed = arg('--session');
  const dir = resumed ? path.dirname(resumed) : arg('--session-dir');
  const id = arg('--session-id');
  fs.mkdirSync(dir, { recursive: true });
  const file = resumed || path.join(dir, 'timestamp_' + id + '.jsonl');
  const entries = resumed ? fs.readFileSync(file, 'utf8').trim().split('\\n').map(JSON.parse) : [];
  const append = entry => { fs.appendFileSync(file, JSON.stringify(entry) + '\\n'); entries.push(entry); };
  if (!resumed) {
    append({ type: 'session', version: 3, id, cwd: process.cwd(), pid: process.pid });
    append({ type: 'session_info', id: 'name', parentId: null, name: arg('--name') });
  }
  if (arg('-e') && prompt !== 'missing-settings') {
    const { default: recorder } = await import(arg('-e'));
    recorder({
      registerFlag() {},
      getFlag: name => arg('--' + name),
      on: (name, handler) => { if (name === 'session_start') handler(); },
      appendEntry: (customType, data) => append({ type: 'custom', id: 'settings-' + entries.length, parentId: entries.at(-1).id, customType, data }),
    });
  }
  const old = entries.findLast(e => e.message?.role === 'assistant')?.message;
  if (prompt === 'handled') return;
  const n = entries.length;
  append({ type: 'message', id: 'user-' + n, parentId: entries.at(-1).id, timestamp: new Date().toISOString(), message: { role: 'user', content: prompt }, args });
  event({ type: 'turn_start' });
  event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start' } });
  event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'private reasoning' } });
  if (prompt.startsWith('wait')) {
    setInterval(() => {}, 1000);
    return;
  }
  if (prompt === 'interrupted') return;
  const usage = (input, output, cost) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } });
  append({ type: 'message', id: 'call-' + n, parentId: entries.at(-1).id, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tool-' + n, name: 'read', arguments: { path: 'hello.txt' } }], stopReason: 'toolUse' } });
  append({ type: 'message', id: 'tool-' + n, parentId: entries.at(-1).id, message: { role: 'toolResult', toolCallId: 'tool-' + n, toolName: 'read', isError: prompt === 'recovered', content: [{ type: 'text', text: 'hello' }], usage: usage(1, 2, 0.005) } });
  event({ type: 'message_end', message: { role: 'assistant', usage: usage(1, 1, 0.1) } });
  event({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: 'hello.txt' } });
  setTimeout(() => {
    event({ type: 'tool_execution_end', toolCallId: 'read-1', toolName: 'read' });
    event({ type: 'turn_start' });
    event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'stream-only draft' } });
    event({ type: 'agent_settled', aborted: false });
    append({ type: 'message', id: 'final-' + n, parentId: entries.at(-1).id, timestamp: new Date().toISOString(), message: {
      role: 'assistant', provider: 'test', model: arg('--model')?.replace(/^test\\//, '') || old?.model || 'default', thinkingLevel: arg('--thinking') || old?.thinkingLevel || 'off',
      content: [{ type: 'thinking', thinking: 'not output' }, { type: 'text', text: 'Final: ' + prompt + ' 😀\\u2028\\u2029' }],
      stopReason: prompt === 'provider-error' ? 'error' : prompt === 'length' ? 'length' : 'stop', errorMessage: prompt === 'provider-error' ? 'provider failed' : undefined,
      usage: usage(3, 5, 0.01),
    } });
    if (prompt === 'post-response-error') { console.error('shutdown failed'); process.exitCode = 7; }
  }, 150);
});
`,
    { mode: 0o700 },
  );
  return { temp, sessions, workspace, fake };
}

export async function until(predicate: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for fake Pi.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
