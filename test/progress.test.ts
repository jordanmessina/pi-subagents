import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { observeProgress, type RunProgress } from '../src/progress.ts';
import { start } from '../src/core.ts';
import { fixture } from './helpers.ts';

test('JSONL progress is incremental, bounded, and tolerant of noise and split UTF-8', async () => {
  const stream = new PassThrough();
  const frames: RunProgress[] = [];
  observeProgress(stream, { name: 'parser' }, (p) => frames.push(p));
  stream.write('noise\n\n{broken}\nnull\n{"type":"message_start"}\n');
  const text = '✅\u2028one\u2029two';
  const line = Buffer.from(
    JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: text },
    }) + '\r\n',
  );
  const split = line.indexOf('✅') + 1;
  stream.write(line.subarray(0, split));
  assert.equal(frames.length, 1);
  stream.write(line.subarray(split));
  assert.equal(frames.at(-1)?.draft, text);
  stream.write(
    '{"type":"tool_execution_start","toolName":"read","args":{"path":"' + 'x'.repeat(300000),
  );
  stream.write('"}}\n{"type":"turn_start"}\n');
  const send = (value: object) => stream.write(JSON.stringify(value) + '\n');
  for (let i = 0; i < 7; i++) {
    send({
      type: 'tool_execution_start',
      toolCallId: `${i}`,
      toolName: 'edit',
      args: { path: `file${i}`, edits: 'hidden' },
    });
  }
  send({
    type: 'tool_execution_start',
    toolCallId: 'shell',
    toolName: 'bash',
    args: { command: 'hidden' },
  });
  assert.equal(frames.at(-1)?.toolCalls, 8);
  assert.equal(frames.at(-1)?.recentTools.length, 5);
  assert.equal(frames.at(-1)?.activity, 'edit file0 +7 more');
  send({ type: 'tool_execution_end', toolCallId: '0' });
  assert.equal(frames.at(-1)?.activity, 'edit file1 +6 more');
  for (let i = 1; i < 7; i++) send({ type: 'tool_execution_end', toolCallId: `${i}` });
  assert.equal(frames.at(-1)?.activity, 'bash');
  send({ type: 'tool_execution_end', toolCallId: 'shell' });
  send({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3 });
  assert.match(frames.at(-1)!.activity, /Retrying/);
  const end = once(stream, 'end');
  stream.end('{"type":"compaction_start"}');
  await end;
  assert.match(frames.at(-1)!.activity, /Compacting/);
  assert.deepEqual(frames[0]?.recentTools, []);
  assert.doesNotMatch(JSON.stringify(frames), /hidden/);
});

test('streaming is observational: callback errors and apparent completion do not change the outcome', async (t) => {
  const { sessions } = fixture(t);
  const activities: string[] = [];
  const options = {
    name: 'observe',
    sessionDir: sessions,
    onProgress(p: RunProgress) {
      activities.push(p.activity);
      throw new Error('observer failure');
    },
  };
  const completed = await start({ ...options, prompt: 'real answer' });
  assert.ok(activities.includes('read hello.txt'));
  assert.match(completed.text, /real answer/);
  assert.equal(completed.usage.totalTokens, 11);
  await assert.rejects(start({ ...options, prompt: 'post-response-error' }), /shutdown failed/);
  assert.equal(activities.at(-1), 'Finishing');
});
