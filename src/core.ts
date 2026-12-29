import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FileEntry, SessionEntry, SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import { summarize, type SessionInspection } from './inspection.ts';
import { observeProgress, type RunProgress, type RunSettings } from './progress.ts';
import { parseSettings, settingsKey, type SessionSettings } from './settings.ts';

export type { SessionInspection } from './inspection.ts';

export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof thinkingLevels)[number];
export type SessionMessage = SessionMessageEntry['message'];
export type AssistantMessage = Extract<SessionMessage, { role: 'assistant' }>;
export type Usage = AssistantMessage['usage'];

export interface SessionLocation {
  cwd?: string;
  sessionDir?: string;
}

export interface InspectionLocation extends SessionLocation {
  /** Opaque entry range returned by start/continue. Omit for the whole session. */
  run?: string;
}

export interface RunOptions extends SessionLocation {
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  /** Omit to inherit on continuation; null delegates selection to Pi (no --tools). */
  tools?: string | null;
  clean?: boolean;
  signal?: AbortSignal;
  /** Optional live snapshots. Only the resolved result is authoritative. */
  onProgress?: (progress: RunProgress) => void;
}

export interface StartOptions extends RunOptions {
  name: string;
}

export interface SessionSnapshot {
  sessionFile: string;
  sessionId: string;
  cwd: string;
  name?: string;
  settings: SessionSettings | null;
  entries: FileEntry[];
  /** Original UTF-8 bytes per entry, excluding line separators. */
  entryBytes: number[];
  activeIds: Set<string>;
  messages: SessionMessage[];
}

export interface RunResult {
  /** Pass back to inspection to see only this invocation. */
  run: string;
  sessionFile: string;
  sessionId: string;
  name?: string;
  model?: string;
  thinking?: string;
  text: string;
  settings: SessionSettings;
  /** Recorded tool errors this invocation, including errors the child recovered from. */
  toolErrors: number;
  /** Usage of this invocation only, including nested tools and compaction. */
  usage: Usage;
}

export interface SessionIdentity {
  sessionFile?: string;
  sessionId?: string;
  name?: string;
}

export interface FailureResult {
  sessionFile: string | null;
  sessionId: string | null;
  name: string | null;
  error: { name: string; message: string; code?: string };
}

/** Carries recovery information without parsing paths out of an error message. */
export class SubagentError extends Error {
  readonly identity: SessionIdentity;

  constructor(cause: unknown, identity: SessionIdentity) {
    super(cause instanceof Error ? cause.message : String(cause), {
      cause: cause instanceof SubagentError ? cause.cause : cause,
    });
    this.name = 'SubagentError';
    const inherited = cause instanceof SubagentError ? cause.identity : {};
    this.identity = {
      sessionFile: identity.sessionFile ?? inherited.sessionFile,
      sessionId: identity.sessionId ?? inherited.sessionId,
      name: identity.name ?? inherited.name,
    };
  }
}

export function failureResult(error: unknown): FailureResult {
  const identity = error instanceof SubagentError ? error.identity : {};
  const cause = error instanceof SubagentError ? error.cause : error;
  const code =
    cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
      ? cause.code
      : undefined;
  return {
    sessionFile: identity.sessionFile ?? null,
    sessionId: identity.sessionId ?? null,
    name: identity.name ?? null,
    error: {
      name: cause instanceof Error ? cause.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
      ...(code ? { code } : {}),
    },
  };
}

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return (thinkingLevels as readonly string[]).includes(value);
}

function expand(value: string): string {
  return path.resolve(value.replace(/^~(?=$|\/)/, os.homedir()));
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export function sessionDirectory({
  cwd = process.cwd(),
  sessionDir,
}: SessionLocation = {}): string {
  const configured = sessionDir || process.env.PI_CODING_AGENT_SESSION_DIR;
  if (configured) return expand(configured);
  if (process.env.PI_SESSION_FILE) {
    try {
      const header = entriesAt(process.env.PI_SESSION_FILE)[0];
      if (header?.type === 'session' && path.resolve(header.cwd) === path.resolve(cwd)) {
        return path.dirname(process.env.PI_SESSION_FILE);
      }
    } catch {
      /* Fall back to Pi's documented default directory. */
    }
  }
  const agentDir = expand(process.env.PI_CODING_AGENT_DIR || '~/.pi/agent');
  const encoded = `--${path
    .resolve(cwd)
    .replace(/^[/\\]/, '')
    .replace(/[/\\:]/g, '-')}--`;
  return path.join(agentDir, 'sessions', encoded);
}

function entriesAt(file: string, sizes?: number[]): FileEntry[] {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  return lines.flatMap((line, index): FileEntry[] => {
    if (!line.trim()) return [];
    try {
      // Native Pi transcripts are the serialization boundary; preserve all entry fields.
      const entry = JSON.parse(line) as FileEntry;
      sizes?.push(Buffer.byteLength(line) - Number(line.endsWith('\r')));
      return [entry];
    } catch (error) {
      if (index === lines.length - 1) return []; // A live append may be incomplete.
      throw error;
    }
  });
}

export function resolveSession(ref: string, options: SessionLocation = {}): string {
  if (!ref) throw new Error('Provide a session path, exact ID, or unique name.');
  if (ref.includes('/') || ref.includes('\\') || ref.endsWith('.jsonl')) return expand(ref);
  const dir = sessionDirectory(options);
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch (error) {
    if (isMissing(error)) throw new Error(`No session found: ${ref}`);
    throw error;
  }
  const matches = files
    .filter((file) => file.endsWith('.jsonl'))
    .flatMap((file) => {
      const full = path.join(dir, file);
      let entries: FileEntry[];
      try {
        entries = entriesAt(full);
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }
      const header = entries[0];
      const name = entries.findLast((entry) => entry.type === 'session_info')?.name;
      return (header?.type === 'session' && header.id === ref) || name === ref ? [full] : [];
    });
  if (matches.length !== 1) {
    throw new Error(
      matches.length
        ? 'Ambiguous session name; use its full path or ID.'
        : `No session found: ${ref}`,
    );
  }
  return matches[0]!;
}

function readNativeSession(sessionFile: string, run?: string): SessionSnapshot {
  const sizes: number[] = [];
  const all = entriesAt(sessionFile, sizes);
  const header = all[0];
  if (header?.type !== 'session' || header.version !== 3 || !header.cwd) {
    throw new Error('Expected a Pi v3 session JSONL with a workspace.');
  }
  // Resolve the historical leaf before walking its parents. Later continuations
  // and branch changes must not change the settings or messages of a saved run.
  let start = 0,
    end = all.length - 1;
  if (run !== undefined) {
    const [first, last, extra] = run.split('..');
    start = all.findIndex((entry) => entry.id === first);
    end = all.findIndex((entry) => entry.id === last);
    if (extra !== undefined || start < 1 || end < start)
      throw new Error('Unknown run. Use the run returned by start or continue for this session.');
  }
  const throughLeaf = run ? all.slice(0, end + 1) : all;
  const entries = run ? throughLeaf.slice(start) : all;
  const nodes = throughLeaf.filter((entry): entry is SessionEntry => entry.type !== 'session');
  const byId = new Map(nodes.map((entry) => [entry.id, entry]));
  const branch: SessionEntry[] = [];
  const seen = new Set<string>();
  let node = nodes.at(-1);
  while (node) {
    if (seen.has(node.id)) throw new Error('Cycle in session entry tree.');
    seen.add(node.id);
    branch.push(node);
    node = node.parentId ? byId.get(node.parentId) : undefined;
  }
  branch.reverse();
  const saved = branch.findLast((e) => e.type === 'custom' && e.customType === settingsKey);
  if (run) for (let i = 0; i < start; i++) seen.delete(all[i]!.id);
  const messages = branch.flatMap((e) =>
    e.type === 'message' && seen.has(e.id) ? [e.message] : [],
  );
  return {
    sessionFile,
    sessionId: header.id,
    cwd: header.cwd,
    name: throughLeaf.findLast((entry) => entry.type === 'session_info')?.name,
    settings: saved?.type === 'custom' ? parseSettings(saved.data) : null,
    entries,
    entryBytes: run ? sizes.slice(start, end + 1) : sizes,
    activeIds: seen,
    messages,
  };
}

export function readSession(ref: string, options: InspectionLocation = {}): SessionSnapshot {
  const sessionFile = resolveSession(ref, options);
  try {
    return readNativeSession(sessionFile, options.run);
  } catch (error) {
    throw new SubagentError(error, { sessionFile });
  }
}

function finalText({ messages }: SessionSnapshot): string {
  const assistant = messages.findLast((message) => message.role === 'assistant');
  const latest = messages.findLast((message) =>
    ['user', 'assistant', 'toolResult'].includes(message.role),
  );
  if (
    !assistant ||
    latest !== assistant ||
    assistant.stopReason !== 'stop' ||
    assistant.content.some((block) => block.type === 'toolCall')
  ) {
    throw new Error(
      assistant?.errorMessage ||
        `No final successful assistant message (last stop reason: ${assistant?.stopReason || 'none'}).`,
    );
  }
  return assistant.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

export function result(ref: string, options?: InspectionLocation): string {
  const snapshot = readSession(ref, options);
  try {
    return finalText(snapshot);
  } catch (error) {
    throw new SubagentError(error, snapshot);
  }
}

export function inspectSession(ref: string, options?: InspectionLocation): SessionInspection {
  return summarize(readSession(ref, options));
}

function usageFor(entries: FileEntry[]): Usage {
  const total: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  for (const entry of entries) {
    const usage =
      entry.type === 'message'
        ? entry.message.role === 'assistant' || entry.message.role === 'toolResult'
          ? entry.message.usage
          : undefined
        : entry.type === 'usage' || entry.type === 'compaction' || entry.type === 'branch_summary'
          ? entry.usage
          : undefined;
    if (!usage) continue;
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const)
      total[key] += usage[key] ?? 0;
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const)
      total.cost[key] += usage.cost?.[key] ?? 0;
    if (usage.reasoning !== undefined) total.reasoning = (total.reasoning ?? 0) + usage.reasoning;
    if (usage.cacheWrite1h !== undefined)
      total.cacheWrite1h = (total.cacheWrite1h ?? 0) + usage.cacheWrite1h;
  }
  return total;
}

async function runPi(
  args: string[],
  cwd: string,
  { prompt, signal, onProgress }: RunOptions,
  settings: RunSettings,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  signal?.throwIfAborted();
  const env = { ...process.env };
  for (const key of [
    'PI_SESSION_ID',
    'PI_SESSION_FILE',
    'PI_PROVIDER',
    'PI_MODEL',
    'PI_REASONING_LEVEL',
  ])
    delete env[key];
  const executable = process.env.PI_SUBAGENT_PI || 'pi';
  const child = onProgress
    ? spawn(executable, ['--mode', 'json', ...args], { cwd, env })
    : spawn(executable, args, { cwd, env, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  let inputError: Error | undefined;
  let forceKill: NodeJS.Timeout | undefined;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-65536);
  });
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') inputError = error;
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, exitSignal) => resolve({ code, signal: exitSignal }));
    },
  );
  const abort = () => {
    child.kill('SIGTERM');
    forceKill ??= setTimeout(() => child.kill('SIGKILL'), 2000).unref();
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    if (onProgress && child.stdout) observeProgress(child.stdout, settings, onProgress);
    child.stdin.end(prompt); // No shell interpolation or @file expansion.
    const outcome = await closed; // Cancellation also waits for actual child exit.
    signal?.throwIfAborted();
    if (inputError) throw inputError;
    return { ...outcome, stderr };
  } finally {
    signal?.removeEventListener('abort', abort);
    if (forceKill) clearTimeout(forceKill);
  }
}

type ExecutionOptions = RunOptions & { name?: string; session?: string };
type ExecutionIdentity = SessionIdentity & { sessionDir?: string };

async function runSession(
  options: ExecutionOptions,
  identity: ExecutionIdentity,
): Promise<RunResult> {
  let { name, session, prompt, cwd, model, thinking, sessionDir, signal } = options;
  signal?.throwIfAborted();
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Provide a nonempty prompt.');
  if (session) identity.sessionFile = resolveSession(session, { cwd, sessionDir });
  const previous = identity.sessionFile ? readSession(identity.sessionFile) : undefined;
  if (previous) Object.assign(identity, { sessionId: previous.sessionId, name: previous.name });
  if (!previous && !name?.trim()) throw new Error('Provide a name for a new session.');
  if (previous && cwd && fs.realpathSync(expand(cwd)) !== fs.realpathSync(previous.cwd)) {
    throw new Error(
      `Session belongs to ${previous.cwd}; omit --cwd or use that workspace. Start a new session to work elsewhere.`,
    );
  }
  cwd = previous?.cwd || expand(cwd || process.cwd());
  if (!previous) {
    model ??=
      process.env.PI_PROVIDER && process.env.PI_MODEL
        ? `${process.env.PI_PROVIDER}/${process.env.PI_MODEL}`
        : undefined;
    const inheritedThinking = process.env.PI_REASONING_LEVEL;
    if (thinking === undefined && inheritedThinking) {
      if (!isThinkingLevel(inheritedThinking))
        throw new Error(`Invalid thinking level: ${inheritedThinking}`);
      thinking = inheritedThinking;
    }
  }
  if (thinking && !isThinkingLevel(thinking))
    throw new Error(`Invalid thinking level: ${thinking}`);
  const saved = previous?.settings;
  if (previous && !saved && (options.tools === undefined || options.clean === undefined)) {
    throw new Error(
      'No saved subagent settings. Explicitly specify both tools and clean for this first continuation (CLI: --tools LIST or --use-pi-tools, and --clean or --no-clean).',
    );
  }
  const settings = parseSettings({
    tools: options.tools === undefined ? (saved?.tools ?? null) : options.tools,
    clean: options.clean === undefined ? (saved?.clean ?? false) : options.clean,
  });
  const { tools, clean } = settings;
  const dir = previous ? path.dirname(previous.sessionFile) : sessionDirectory({ cwd, sessionDir });
  const sessionId = previous?.sessionId || randomUUID();
  Object.assign(identity, { sessionId, sessionDir: dir });
  const args = [
    '--print',
    ...(previous
      ? ['--session', previous.sessionFile]
      : ['--session-id', sessionId, '--session-dir', dir, '--name', name!]),
  ];
  for (const [key, value] of Object.entries({ model, thinking, tools }))
    if (value) args.push(`--${key}`, value);
  if (clean) args.push('--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates');
  if (!saved || saved.tools !== tools || saved.clean !== clean) {
    const recorder = new URL(
      import.meta.url.endsWith('.ts') ? './settings.ts' : './settings.js',
      import.meta.url,
    );
    args.push('-e', fileURLToPath(recorder), `--${settingsKey}`, JSON.stringify(settings));
  }
  const prior = previous?.messages.findLast((message) => message.role === 'assistant');
  const outcome = await runPi(args, path.resolve(cwd), options, {
    name: identity.name,
    model: model ?? (prior ? `${prior.provider}/${prior.model}` : undefined),
    thinking: thinking ?? prior?.thinkingLevel,
  });
  let sessionFile = previous?.sessionFile;
  if (!sessionFile && fs.existsSync(dir)) {
    const file = fs.readdirSync(dir).find((file) => file.endsWith(`_${sessionId}.jsonl`));
    if (file) sessionFile = path.join(dir, file);
  }
  identity.sessionFile = sessionFile;
  if (outcome.code !== 0) {
    throw new Error(
      `Pi failed (${outcome.signal || `exit ${outcome.code}`})${sessionFile ? `; session: ${sessionFile}` : ''}: ${outcome.stderr.trim() || 'no diagnostics'}`,
    );
  }
  if (!sessionFile) throw new Error('Pi exited without creating a session.');
  const completed = readSession(sessionFile);
  if (
    !completed.settings ||
    completed.settings.tools !== tools ||
    completed.settings.clean !== clean
  ) {
    throw new Error('Pi did not persist the requested subagent settings. Inspect before retrying.');
  }
  const lastAssistant = completed.messages.findLast((message) => message.role === 'assistant');
  const finalEntry = completed.entries.findLast(
    (entry) => entry.type === 'message' && entry.message === lastAssistant,
  );
  const previousIds = new Set(previous?.entries.map((entry) => entry.id));
  if (previous && (!finalEntry || previousIds.has(finalEntry.id))) {
    throw new Error(
      'Pi did not produce a new assistant response; refusing to return the previous answer.',
    );
  }
  const added = completed.entries.filter(
    (entry) => entry.type !== 'session' && !previousIds.has(entry.id),
  );
  const text = finalText(completed);
  return {
    run: `${added[0]!.id}..${added.at(-1)!.id}`,
    name: completed.name,
    sessionId: completed.sessionId,
    sessionFile,
    model: lastAssistant ? `${lastAssistant.provider}/${lastAssistant.model}` : undefined,
    thinking: lastAssistant?.thinkingLevel,
    text,
    settings,
    toolErrors: added.filter(
      (e) => e.type === 'message' && e.message.role === 'toolResult' && e.message.isError,
    ).length,
    usage: usageFor(added),
  };
}

async function run(options: ExecutionOptions): Promise<RunResult> {
  const identity: ExecutionIdentity = { name: options.name };
  try {
    return await runSession(options, identity);
  } catch (error) {
    // Cancellation/spawn errors can bypass the normal post-exit lookup. Recover
    // the native path if Pi managed to persist a session before failing.
    if (!identity.sessionFile && identity.sessionDir && identity.sessionId) {
      try {
        const file = fs
          .readdirSync(identity.sessionDir)
          .find((file) => file.endsWith(`_${identity.sessionId}.jsonl`));
        if (file) identity.sessionFile = path.join(identity.sessionDir, file);
      } catch {
        /* Preserve the original failure if discovery also fails. */
      }
    }
    throw new SubagentError(error, identity);
  }
}

export function start(options: StartOptions): Promise<RunResult> {
  return run(options);
}

export function continueSession(session: string, options: RunOptions): Promise<RunResult> {
  return run({ ...options, session });
}
