# Pi subagents

A TypeScript package with **two thin entrypoints sharing one core**:

- **CLI:** point an agent at this directory and have it run the command.
- **Pi extension:** install the directory to get native tools, also callable from codemode.

Both start independent Pi processes, **block until completion**, and return the final assistant
answer plus the session identity. Both can continue existing sessions and inspect their history.
Only Pi's native session JSONL is persisted—no registry, locks, logs, result files, or PID polling.

Requires **Node 22.19+** and a configured `pi` executable on PATH. Tested against Pi 1.1.0 and 1.10.0.

## Setup

```bash
cd /path/to/pi-subagents
npm ci
npm run build
```

### Option 1: command line

An agent can read this README and call the built CLI from any directory:

```bash
node /path/to/pi-subagents/dist/cli.js start auth-review \
  --cwd /path/to/project \
  --model openai/gpt-6.1-sol --thinking high -- \
  'Review authentication. Do not modify files.'
```

For development, run the TypeScript entrypoint without building:

```bash
npm run --silent cli -- start auth-review --cwd /path/to/project -- 'Review authentication.'
```

`npm run` uses this package's working directory; supply `--cwd` for the target project.
Optionally run `npm link` to expose the built CLI as `pi-subagents` on PATH.

### Option 2: Pi extension

Install the **package directory**, not a copy of the extension file (it imports the shared core):

```bash
pi install /absolute/path/to/pi-subagents
```

Restart Pi or run `/reload`. For a one-invocation trial without installing:

```bash
pi -e /absolute/path/to/pi-subagents/src/extension.ts
```

Pi loads the TypeScript entrypoint directly; the package's `pi.extensions` manifest declares it.
No build is required for extension loading. This does not install a global CLI command.

The extension registers:

| Tool                | Purpose                                                                     |
| ------------------- | --------------------------------------------------------------------------- |
| `subagent_start`    | Start a fresh named session and wait for its final answer                   |
| `subagent_continue` | Send a follow-up to an existing session and wait for the new answer         |
| `subagent_inspect`  | Read its summary, full native history, or final result without a model call |

Start parameters:

```json
{
  "name": "auth-review",
  "cwd": "/path/to/project",
  "model": "openai/gpt-6.1-sol",
  "thinking": "high",
  "tools": "read,grep,find,ls",
  "clean": true,
  "prompt": "Review authentication. Do not modify files."
}
```

### Continue a conversation

The child process exits when it finishes. `subagent_continue` launches a new Pi process against
**the same native session**. It restores the conversation and workspace, keeps the saved model,
reasoning level, `tools` and `clean` settings, and returns only the new answer. The original
parent doesn't need to stay running or resend the conversation.

If `auth-review` is unique in the current session directory, the follow-up needs just two fields:

```json
{
  "session": "auth-review",
  "prompt": "Explain the second finding."
}
```

For a different session directory or an ambiguous name, pass the returned `sessionFile` as
`session`. See [remembered tool settings](#remembered-tool-settings) for overrides and older sessions.

Start and continue return `sessionFile`, `sessionId`, `name`, `model`, `thinking`, `settings`,
`toolErrors` and `text`. Distinguish execution from task success:

- **Execution failure:** the extension returns `error`, known session identity and Pi's `isError`
  flag. In codemode, check for `response.error` even on a fulfilled promise. Direct Node API
  calls reject on failure.
- **Child answered:** `toolErrors` counts new native `toolResult` messages with `isError` in this
  invocation, including errors the child recovered from. A nonzero count does not invalidate the
  answer, and zero does not prove the task succeeded. Ask for verifiable outputs and check them
  before starting dependent work.

Direct model-facing output is a JSON envelope containing the **entire final answer**, identical
to the complete structured result available to codemode. Only the terminal display shows a
preview. No follow-up tool call is needed to read the rest of an answer.
No temporary output files are created. Child usage is reported through Pi's tool accounting.
Cancellation and parent-session shutdown abort owned child work.

### Live progress in Pi

Direct calls get a live row in Pi's terminal UI (TUI). Each child updates independently, even
when several are running in parallel. For example:

```text
subagent auth-review · Review authentication. Do not modify files.
● 0:18  Waiting for model · last: read src/auth.ts
openai/gpt-6.1-sol · high · 3 turns · 4 tools · 12,940 tokens · $0.024
```

- **While running:** see elapsed time, the current activity, tool calls, and usage as Pi reports it.
  Press **Ctrl+O** (Pi's `app.tools.expand` binding by default) to see the full task, the five most
  recent tool labels, and a rolling preview of the child's draft text. Thinking is shown as a
  status, never as reasoning text. Tool labels can include file paths, not shell commands or file contents.
  The counter tracks Pi tool calls, not work inside a tool. A single long-running call can show
  `1 tool` while the clock advances; the row does not show that tool's internal progress.
- **After completion:** the compact row shows a preview and invocation stats. A completed run
  with recorded tool errors shows **⚠ 1 tool error** (or the actual count) instead of **✓ Done**.
  Expand for the launch settings, session path and full Markdown answer or error. Inspection
  rows show **✓ Read** and expand to the requested data. Press the same key again to collapse.
- **Inside codemode:** Pi gives the script one tool row, not one per nested call. A temporary widget
  above the editor shows up to five active children plus an overflow count. It disappears when they
  finish; the script still controls what it returns.

The extension consumes `pi --mode json --print` events for display only. Partial updates may be
visible to JSON/RPC clients. They do not become conversation messages, and drafts and recent tool
labels are not saved in the parent's final tool details. Completion still requires a successful
process exit and a new, valid answer in the native session. Collapsing the display never shortens
what the model or codemode receives. The CLI's stdout/stderr contract is unchanged.

## Instructions for calling agents

1. Give fresh sessions descriptive, unique names. Use the name for follow-ups in the same session
   directory; keep `sessionFile` for use elsewhere or when names collide.
2. **Wait for a call to return before continuing that same session. Never run two writers against
   one session simultaneously.** This is a caller rule, not a file lock. It also applies to
   interactive Pi processes and calls made through different entrypoints.
3. Issue independent `subagent_start` calls in the same turn to run them in parallel. No wrapper
   is required. For concurrent edits, use separate worktrees or avoid overlapping changes.
   A separate conversation is not a permission sandbox.
4. Continue an existing session for follow-ups; do not start a new session just to ask the same
   agent a second question. It restores the saved history and workspace.
5. After a failure or external tool timeout, inspect before retrying. Do not blindly launch
   another writer if the original process might still be running.
6. Ask children to include everything the parent needs in their final answers; those answers
   are returned in full. Inspect raw history only when you need additional execution details.

## CLI start, continue, and inspect

`start` and `continue` wait for the actual Pi process to exit and check both its exit status and
recorded response. Default output is one JSON object with the session path/ID, name, model,
reasoning level, saved `settings`, final `text`, and this invocation's `toolErrors` and `usage`.

Once a call has returned:

```bash
node /path/to/pi-subagents/dist/cli.js continue /path/to/session.jsonl -- \
  'Explain the second finding and suggest a fix.'

# Override model/reasoning for this follow-up; print only its final answer:
node /path/to/pi-subagents/dist/cli.js continue /path/to/session.jsonl \
  --model openai/gpt-6.1-sol --thinking low --text -- \
  'Summarize the findings in three bullets.'

node /path/to/pi-subagents/dist/cli.js result /path/to/session.jsonl
node /path/to/pi-subagents/dist/cli.js inspect /path/to/session.jsonl
node /path/to/pi-subagents/dist/cli.js history /path/to/session.jsonl
```

`SESSION` can be a full path, exact ID, or unique display name in the selected session directory.
Duplicate names are rejected as ambiguous. For a session in another project, prefer its full path.
`result` is a snapshot read, not a completion check; await the active call first.
`inspect` includes settings, latest assistant and tool calls/results; `history` includes all raw native
entries, including older branches, compaction records, and system declarations.

### CLI output contract

| Command                           | Successful stdout                                                 |
| --------------------------------- | ----------------------------------------------------------------- |
| `start`, `continue`               | One JSON object with identity, final `text`, and invocation usage |
| `start --text`, `continue --text` | Final answer text only                                            |
| `result`                          | Final answer text only                                            |
| `inspect`                         | JSON overview object                                              |
| `history`                         | JSON array of raw native entries                                  |

On failure, stdout is empty, stderr contains one JSON error object, and the exit status is
nonzero. This also applies to `--text`. No regex extraction of paths from prose is needed:

```json
{
  "sessionFile": "/path/to/session.jsonl",
  "sessionId": "session-id",
  "name": "auth-review",
  "error": { "name": "Error", "message": "The provider failed." }
}
```

Unknown identity fields are `null` (for example, a startup failure before Pi wrote a file).
A known path may also refer to a requested missing/invalid session; check it before retrying.
Missing option values are rejected rather than consuming the next flag as a value.

### Run options (CLI and extension)

| CLI flag                 | Tool/API property | Meaning                                                                     |
| ------------------------ | ----------------- | --------------------------------------------------------------------------- |
| `--model PROVIDER/MODEL` | `model`           | Model selection                                                             |
| `--thinking LEVEL`       | `thinking`        | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`                |
| `--cwd DIR`              | `cwd`             | Workspace for a fresh session; continuation restores its recorded workspace |
| `--session-dir DIR`      | `sessionDir`      | Native storage or name/ID lookup directory                                  |
| `--tools LIST`           | `tools`           | Pi tool selection, e.g. `read,grep,find,ls`                                 |
| `--use-pi-tools`         | `tools: null`     | Omit Pi's `--tools` flag and let Pi select tools                            |
| `--clean`                | `clean: true`     | Disable discovered extensions, MCP, skills and prompt templates             |
| `--no-clean`             | `clean: false`    | Allow normal Pi resource discovery                                          |
| `--text`                 | —                 | CLI final text only rather than JSON                                        |

Fresh starts inherit the parent model/reasoning when available; otherwise Pi selects its defaults.
The extension reads its parent settings from Pi's context, not stale environment variables.
**Continuations retain their own saved model/reasoning unless explicitly overridden.**
Pi clamps reasoning to model capabilities.

### Remembered tool settings

Starts default to `settings: { tools: null, clean: false }`. On continuation, omitted fields keep
**that child branch's** values, even with a different parent or entrypoint. Explicit changes
persist. A small, explicitly loaded child extension uses `pi.appendEntry()` on startup to record
new or changed settings as native `pi-subagents-settings` custom entries, outside the model
context. Pi remains the only writer. A setting change can persist even if the subsequent task
fails. Inspect `settings` before retrying.

**Older or externally created sessions** have `settings: null`. For their first continuation,
explicitly supply both `tools` and `clean` so missing metadata never silently expands access:

```bash
pi-subagents continue /path/to/old.jsonl --tools read,grep,find,ls --clean -- 'Review only.'
```

These are launch options, not a permissions audit. `tools: null` leaves selection to Pi: Pi 1.10
can restore tools from its native transcript, while 1.1 can use startup defaults. Pass an explicit
list when selection matters. `clean` disables discovery, not explicit extensions, context files,
settings, filesystem access or credentials. It is not a sandbox. Running plain `pi --session`
directly does not apply this package's recorded flags.

## Parallel calls and codemode

With the extension installed, codemode can call the tools directly—no shell construction:

```js
const completed = await Promise.allSettled([
  tools.subagent_start({
    name: 'auth',
    cwd: '/path/to/project',
    thinking: 'high',
    prompt: 'Review authentication.',
  }),
  tools.subagent_start({
    name: 'tests',
    cwd: '/path/to/project',
    thinking: 'low',
    prompt: 'Review test coverage.',
  }),
]);
for (const item of completed) {
  if (item.status === 'rejected') {
    text({ error: item.reason.message });
  } else if ('error' in item.value) {
    text({ error: item.value.error, sessionFile: item.value.sessionFile });
  } else {
    text(item.value); // Check toolErrors and the answer before dependent work.
  }
}
```

Each successful result means that child has finished. Keep its `sessionFile` in context and use it
with `tools.subagent_continue({session, prompt})` later. `subagent_inspect` defaults to `summary`:
its `data` is an overview object with identity, latest assistant, and tool calls/results.
`history` returns a raw-entry array in `data`; `result` returns final answer text in `data`.
For example:

```js
const inspection = await tools.subagent_inspect({
  session: '/path/to/session.jsonl',
  view: 'result',
});
if ('error' in inspection) text(inspection);
else text(inspection.data); // Complete final text.
```

Successful structured result:

```json
{ "sessionFile": "/path/to/session.jsonl", "view": "result", "data": "The final answer." }
```

Without the extension, use `Promise.allSettled()` over independent `tools.bash` calls to the CLI.
Set a sufficient bash/tool deadline. There is no internal timeout, detached worker, separate
`wait` step, or concurrency limit imposed by this package.

## Output size and host limits

**Direct extension calls return the full result in one response.** Start/continue return the
entire final answer text; inspection returns all data for the requested view; errors retain
their complete message and identity. Model-facing JSON and codemode structured data contain the
same complete payload. There is no wrapper output cap, pagination, or overflow file.
The native session path is provided for continuation and optional inspection, not as a required
second step to retrieve the rest of a completed answer.

Pi 1.1.0's normal custom-extension tool path does not apply a generic per-result byte/line cap.
Bash's 2,000-line/50-KiB limit is specific to bash, not to direct extension results. Large tool
results still consume the parent model's context window and are subject to provider request
limits and normal Pi context management; unlimited input is not guaranteed. A model's output
token limit is separate: the child's answer becomes input to the parent.

The CLI also prints its full output. When invoked through Pi's built-in bash tool, **Pi** handles
bash's own model-facing limit and supplies a native full-output path on overflow. Use normal
`read`/`bash` tools on that path if needed; no wrapper-specific recovery system is added.
Codemode likewise receives the complete structured tool result, but printing it through a
codemode script remains subject to codemode's own script-output budget.

## Shared Node/TypeScript API

```ts
import { start, continueSession, readSession } from 'pi-subagents';

const [auth, tests] = await Promise.all([
  start({ name: 'auth', cwd: '/path/to/project', prompt: 'Review authentication.' }),
  start({ name: 'tests', cwd: '/path/to/project', prompt: 'Review test coverage.' }),
]);
const followup = await continueSession(auth.sessionFile, {
  prompt: 'Explain the second finding.',
  thinking: 'medium',
});
console.log(followup.text);
// readSession(auth.sessionFile): native entries and recorded branch messages
```

`start` and `continueSession` optionally accept `onProgress: (snapshot: RunProgress) => void`.
Snapshots are best-effort and scoped to the current invocation. Await the returned promise for
completion and authoritative usage. With no callback, the core skips JSON streaming.

Both functions also accept an optional `AbortSignal`. Cancellation terminates the child
and awaits its exit, with forced termination after a short grace period if necessary. CLI signals
are forwarded into the same cancellation path. External side effects cannot be undone.

## Storage and errors

Storage uses explicit `sessionDir`, then `PI_CODING_AGENT_SESSION_DIR`, then the parent's native
session directory when the workspace matches, otherwise Pi's documented
`~/.pi/agent/sessions/--encoded-workspace--/` (respecting `PI_CODING_AGENT_DIR`).
For custom settings-only storage outside the parent's workspace, pass `sessionDir` explicitly.
Full-path continuation uses that exact existing file. `PI_SUBAGENT_PI` can override the executable.

Diagnostics are captured in memory, not log files. Nonzero exits, provider errors,
model-truncated/incomplete answers, and continuations with no new assistant response are failures.
Successful long answers are returned in full and remain complete in the native session.
The old answer is never returned as if it were a successful follow-up.

API failures throw `SubagentError`, carrying `error.identity` with the native path/ID/name when
known. The exported `failureResult(error)` normalizes it to the same serializable error envelope
used by CLI stderr and extension structured errors, including cancellation after a session was
persisted. It never creates recovery files. Inspect before retrying, and do not infer from an
external timeout alone that no writer remains.

## Project structure and development

```text
src/
  core.ts          # Shared execution, continuation, native-session reads, usage
  cli.ts           # CLI argument parsing/output only
  extension.ts     # Pi tool schemas, context and progress adapters
  progress.ts      # Bounded, incremental JSON event stream reader
  settings.ts      # Native child settings recorder and validation
  tui.ts           # Pi tool renderers and nested-call progress widget
  index.ts         # Public API exports
test/
  core.test.ts
  extension.test.ts
  progress.test.ts
  helpers.ts       # Fake Pi executable shared by the test suites
```

```bash
npm run check         # Formatting, strict typecheck, build, tests
npm run format        # Format source/tests/docs
npm run build         # JS, declarations, source maps in dist/
npm run cli -- --help
npm pack --dry-run    # Check CLI + TypeScript-extension distribution contents
```

Tests cover parallel blocking calls, branch-local tool settings, CLI text/JSON modes, native
inspection, stale-answer rejection, structured process/provider errors, cancellation, usage
deltas, missing CLI option values, complete large CLI and direct-extension output, complete
large inspection/error results, Unicode/escaping, no sidecars, and **loading source, compiled, and package entrypoints through
Pi's real loader**.
They also exercise Pi's real tool-row renderer, recovered tool errors, nested progress, cancellation, split UTF-8,
malformed events, and oversized frames. They use a fake child executable and require no model calls or credentials.

Pi, Pi TUI, and TypeBox are host-provided optional peers, not bundled runtime dependencies. Development
pins Pi's related packages to a matching 1.1.0 family and patches its development-only `undici`
dependency; the CLI/core emit only Node runtime imports. This package does not change or upgrade
your installed Pi.
