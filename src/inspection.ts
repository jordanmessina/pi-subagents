import type { FileEntry } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, SessionSnapshot } from './core.ts';

// Budget the encoded JSON, not the unescaped text. Leave room for the session
// path and paging fields; the extension checks the final envelope too.
const pageBytes = 48 * 1024;
const discoveryBytes = 12 * 1024;
const maxImageBytes = 5 * 1024 * 1024;

export interface ImageBlock {
  type: 'image';
  mimeType: string;
  data: string;
}

export interface InspectionOptions {
  offset?: number;
  limit?: number;
  filter?: string;
  // Supplied by the Pi extension. The standalone CLI/core have no runtime dependencies.
  dimensions?: (data: string, mimeType: string) => { widthPx: number; heightPx: number } | null;
}

function preview(text: string, limit = 240): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') + '… [truncated]';
}

// Keep the filename visible even when the parent directory is very long.
function pathPreview(path: string) {
  return path.length <= 120 ? path : '…' + path.slice(-119).replace(/^[\uDC00-\uDFFF]/, '');
}

function imageBytes(image: ImageBlock) {
  return Buffer.byteLength(image.data, 'base64');
}

// Also handles images nested in arguments, custom entries or tool details. Do
// not let a JSON preview turn an attachment or provider replay data into text.
function inspectionJSON(value: unknown): string {
  return JSON.stringify(value, (key, item) => {
    if (key === 'thinkingSignature' || key === 'thoughtSignature' || key === 'textSignature')
      return undefined;
    if (item?.type === 'thinking') return { type: 'thinking', omitted: true };
    if (item?.type === 'image' && typeof item.data === 'string')
      return { type: 'image', mimeType: item.mimeType, sizeBytes: imageBytes(item), omitted: true };
    return item;
  });
}

type Payload = { type: 'image'; image: ImageBlock } | { type: 'text' | 'json'; text: string };

type Part = Payload & {
  ref: string;
  source: string;
  tool?: string;
  status?: 'success' | 'error';
  durationMs?: number;
  toolCallId?: string;
  readPath?: string;
};

/** The only addressable data. Rebuild refs from native IDs and block positions,
 * never interpret model input as a property path, filename, or raw JSON selector. */
function parts(entry: FileEntry): Part[] {
  const items: Part[] = [];
  const add = (
    suffix: string | number,
    source: string,
    payload: Payload,
    tool?: string,
    toolCallId?: string,
  ): Part => {
    const part = { ref: `${entry.id}:${suffix}`, source, tool, toolCallId, ...payload };
    items.push(part);
    return part;
  };
  const text = (value: string): Payload => ({ type: 'text', text: value });
  const json = (value: unknown): Payload => ({ type: 'json', text: inspectionJSON(value ?? null) });
  if (entry.type === 'branch_summary' || entry.type === 'compaction') {
    add('summary', entry.type, text(entry.summary));
  } else if (entry.type === 'custom_message' || entry.type === 'message') {
    const m = entry.type === 'message' ? entry.message : undefined;
    if (m?.role === 'bashExecution') {
      add('output', 'output', text(m.output), 'bash');
      add('command', 'command', text(m.command), 'bash');
    } else if (m?.role === 'compactionSummary' || m?.role === 'branchSummary') {
      add('summary', m.role, text(m.summary));
    } else if (m?.role !== 'system') {
      const result = m?.role === 'toolResult' ? m : undefined;
      const source = result ? 'output' : (m?.role ?? 'custom');
      const content = entry.type === 'custom_message' ? entry.content : m?.content;
      if (typeof content === 'string') add(0, source, text(content));
      else if (Array.isArray(content)) {
        for (const [i, block] of content.entries()) {
          if (block.type === 'toolCall') {
            const call = add(i, 'arguments', json(block.arguments), block.name, block.id);
            if (block.name === 'read' && typeof block.arguments?.path === 'string')
              call.readPath = block.arguments.path;
          }
          if (block.type === 'text')
            add(i, source, text(block.text), result?.toolName, result?.toolCallId);
          if (block.type === 'image')
            add(i, source, { type: 'image', image: block }, result?.toolName, result?.toolCallId);
        }
      }
      if (m?.role === 'assistant' && m.errorMessage) add('error', 'error', text(m.errorMessage));
      if (result) {
        if (result.details != null)
          add('details', 'details', json(result.details), result.toolName, result.toolCallId);
        if ('structuredContent' in result && result.structuredContent != null)
          add(
            'structured',
            'structured',
            json(result.structuredContent),
            result.toolName,
            result.toolCallId,
          );
        if (items.length === 0)
          add('empty', 'output', text(''), result.toolName, result.toolCallId);
        for (const item of items) {
          item.status = result.isError ? 'error' : 'success';
          item.durationMs = result.durationMs;
        }
      }
    }
  }
  // A read often stores a short note followed by the actual screenshot. Make
  // the image the primary ref, and keep every other block separately reachable.
  const primary = items.find((item) => item.type === 'image') ?? items[0];
  if (primary) primary.ref = entry.id;
  return items;
}

function size(part: Part) {
  // Pi's compaction heuristic, not provider billing. Never estimate base64 as text.
  return part.type === 'image'
    ? { sizeBytes: imageBytes(part.image), estimatedTokens: 1200 }
    : { sizeBytes: Buffer.byteLength(part.text), estimatedTokens: Math.ceil(part.text.length / 4) };
}

function describe(part: Part, dimensions?: InspectionOptions['dimensions']) {
  const { ref, source, type, tool, status, durationMs } = part;
  const info = {
    ref,
    type,
    source,
    tool: tool && preview(tool, 100),
    status,
    durationMs,
    ...size(part),
  };
  if (part.type !== 'image') return { ...info, preview: preview(part.text) };
  const { mimeType, data } = part.image;
  const dims = dimensions?.(data.slice(0, 128 * 1024), mimeType);
  const mime = preview(mimeType, 80);
  return {
    ...info,
    mimeType: mime,
    width: dims?.widthPx,
    height: dims?.heightPx,
    preview: dims ? `${mime} ${dims.widthPx}×${dims.heightPx}` : mime,
  };
}

export interface InspectionRow {
  ref: string;
  type: 'text' | 'json' | 'image';
  source: string;
  tool?: string;
  status?: 'success' | 'error';
  durationMs?: number;
  offset: number;
  entrySizeBytes: number;
  /** Matching tool arguments, even when calls ran in parallel. */
  callRef?: string;
  /** Image from a read call. Long paths show the filename end; callRef has the full path. */
  sourcePath?: string;
  sizeBytes: number;
  estimatedTokens: number;
  preview: string;
  mimeType?: string;
  width?: number;
  height?: number;
}

type AssistantPreview = Pick<
  AssistantMessage,
  'provider' | 'model' | 'stopReason' | 'errorMessage'
> & { text: string };

function matches(part: Part, filter: string) {
  if (filter === 'images') return part.type === 'image';
  if (filter === 'errors') return part.status === 'error' || part.source === 'error';
  return part.tool === filter;
}

function counts() {
  return { blocks: 0, sizeBytes: 0, estimatedTokens: 0 };
}

/** Newest first. Count the whole selected branch, but only format the page we return. */
export function discover(snapshot: SessionSnapshot, options: InspectionOptions = {}) {
  const { sessionId, name, cwd, settings, entries, messages, activeIds, entryBytes } = snapshot;
  const { offset = 0, limit = Infinity, filter, dimensions } = options;
  const totals = {
    entries: 0,
    sizeBytes: 0,
    estimatedTokens: 0,
    toolCalls: 0,
    toolResults: 0,
    toolErrors: 0,
    images: 0,
  };
  const content = { text: counts(), json: counts(), image: counts() };
  const recent: InspectionRow[] = [];
  // Results precede their calls in this reverse walk. Only retain unmatched
  // rows on this page, not the full session's call arguments or outputs.
  const pending = new Map<string, InspectionRow[]>();
  let total = 0;
  let left = discoveryBytes;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== 'session' && !activeIds.has(entry.id)) continue;
    totals.entries++;
    totals.sizeBytes += entryBytes[i]!;
    if (entry.type === 'message' && entry.message.role === 'toolResult') {
      totals.toolResults++;
      if (entry.message.isError) totals.toolErrors++;
    }
    for (const part of parts(entry).reverse()) {
      // Pi often appends details: {} to failures. Keep old refs valid, but don't
      // let an empty wrapper displace the actual error in a one-item preview.
      if (part.source === 'details' && part.type === 'json' && part.text === '{}') continue;
      if (part.source === 'arguments') {
        totals.toolCalls++;
        if (part.toolCallId) {
          for (const row of pending.get(part.toolCallId) ?? []) {
            row.callRef = part.ref;
            if (row.type === 'image' && part.readPath) row.sourcePath = pathPreview(part.readPath);
          }
          pending.delete(part.toolCallId);
        }
      }
      if (part.type === 'image') totals.images++;
      const stats = content[part.type];
      stats.blocks++;
      const { sizeBytes, estimatedTokens } = size(part);
      stats.sizeBytes += sizeBytes;
      stats.estimatedTokens += estimatedTokens;
      totals.estimatedTokens += estimatedTokens;
      if (filter && !matches(part, filter)) continue;
      if (total++ < offset || recent.length >= limit || left <= 0) continue;
      const row = { ...describe(part, dimensions), offset: i, entrySizeBytes: entryBytes[i]! };
      left -= Buffer.byteLength(JSON.stringify(row)) + 1;
      if (left < 0) continue;
      recent.push(row);
      if (part.status && part.toolCallId) {
        const group = pending.get(part.toolCallId) ?? [];
        group.push(row);
        pending.set(part.toolCallId, group);
      }
    }
  }
  // callRef and sourcePath arrive after the initial byte check. Page any rows
  // they push over budget, without advancing the cursor past those rows.
  let bytes = Buffer.byteLength(JSON.stringify(recent));
  while (bytes > discoveryBytes && recent.length) {
    bytes -= Buffer.byteLength(JSON.stringify(recent.pop())) + 1;
  }
  if (offset < total && recent.length === 0)
    throw new Error('Cannot fit a preview. Check offset and limit or use history.');
  const last = messages.findLast((m) => m.role === 'assistant');
  const lastAssistant: AssistantPreview | undefined = last && {
    model: last.model,
    provider: last.provider,
    stopReason: last.stopReason,
    errorMessage: last.errorMessage && preview(last.errorMessage),
    text: preview(
      last.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n'),
      1200,
    ),
  };
  const end = offset + recent.length;
  return {
    data: {
      sessionId,
      name,
      cwd,
      settings,
      lastAssistant,
      totals,
      content,
      recent,
      truncated: offset > 0 || end < total,
    },
    total,
    nextOffset: end < total ? end : undefined,
  };
}

export type InspectionSummary = ReturnType<typeof discover>['data'];

// Preserve the grouped CLI/TypeScript lists without sending them to the parent
// in addition to the same recent activity. A result can have several refs.
export function summarize(snapshot: SessionSnapshot) {
  const { recent, ...summary } = discover(snapshot).data;
  const rows = recent.reverse();
  return {
    sessionFile: snapshot.sessionFile,
    ...summary,
    toolCalls: rows.filter((r) => r.source === 'arguments'),
    toolResults: rows.filter((r) => r.status),
    messages: rows.filter((r) => r.source !== 'arguments' && !r.status),
  };
}
export type SessionInspection = ReturnType<typeof summarize>;

/** Retrieve exactly one advertised item. Attachments travel separately from JSON. */
export function retrieve(snapshot: SessionSnapshot, ref: string, options: InspectionOptions = {}) {
  const { offset, limit, dimensions } = options;
  const id = ref.split(':', 1)[0];
  const entry = snapshot.entries.find((e) => e.id === id);
  const part = entry && parts(entry).find((p) => p.ref === ref);
  if (!part) throw new Error('Unknown ref. Copy a ref from this session or run’s inspection.');
  if (part.type === 'image') {
    if (offset !== undefined || limit !== undefined)
      throw new Error('Image refs do not take offset or limit.');
    const { mimeType, data } = part.image;
    if (!/^image\/(png|jpeg|webp|gif)$/.test(mimeType) || typeof data !== 'string' || !data)
      throw new Error('Unsupported or missing image. See the original session file.');
    if (imageBytes(part.image) > maxImageBytes)
      throw new Error('Image exceeds 5 MiB. See the original session file.');
    const image: ImageBlock = { type: 'image', mimeType, data };
    return { page: { type: 'image', data: describe(part, dimensions) }, image };
  }
  if (
    part.type === 'json' &&
    offset === undefined &&
    limit === undefined &&
    Buffer.byteLength(part.text) <= pageBytes
  ) {
    return { page: { type: 'json', data: JSON.parse(part.text) as unknown } };
  }
  return {
    page: {
      type: part.type === 'json' ? 'json-text' : 'text',
      ...resultPage(part.text, offset, limit),
    },
  };
}

/** Offsets count native entries, including the session header and inactive branches. */
export function historyPage(entries: FileEntry[], offset = 0, limit = entries.length) {
  const data: unknown[] = [];
  let left = pageBytes;
  for (let i = offset; i < entries.length && data.length < limit; i++) {
    const entry = entries[i]!;
    let json = inspectionJSON(entry);
    if (Buffer.byteLength(json) + 1 > pageBytes) {
      json = JSON.stringify({
        id: preview(entry.id),
        type: entry.type,
        omitted: 'Entry too large; see sessionFile',
      });
    }
    left -= Buffer.byteLength(json) + 1;
    if (left < 0) break;
    data.push(JSON.parse(json));
  }
  const end = offset + data.length;
  return { data, total: entries.length, nextOffset: end < entries.length ? end : undefined };
}

/** Answer pages concatenate exactly, including non-BMP characters and JSON escapes. */
export function resultPage(text: string, offset = 0, limit = text.length) {
  const chars: string[] = [];
  const maxChars = Math.min(limit, pageBytes);
  let total = 0;
  for (const char of text) {
    if (total >= offset && chars.length < maxChars) chars.push(char);
    total++;
  }
  let data = chars.join('');
  while (Buffer.byteLength(JSON.stringify(data)) > pageBytes) {
    chars.length = Math.floor(chars.length / 2);
    data = chars.join('');
  }
  const end = offset + chars.length;
  return { data, total, nextOffset: end < total ? end : undefined };
}
