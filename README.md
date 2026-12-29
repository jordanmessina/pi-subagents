![pi-subagents — a terminal robot sends three smaller robots out over a mountain sunset](assets/banner.png)

# pi-subagents

**Your agent already knows how to delegate. Give it the tools.**

This [Pi](https://pi.dev/) extension gives your agent three tools to **start, continue, and
inspect** independent Pi conversations. There's also a [CLI](#cli) that works with the same sessions.

Ask one subagent to trace a bug while another looks for missing tests. Tomorrow, open a fresh
Pi session in the same project and ask either one a follow-up **by name**. It still has its own
conversation history.

## Install

You'll need Node.js 22.19+, a configured `pi` on your `PATH`, and Git access to this repository.

```bash
pi install git:github.com/jordanmessina/pi-subagents
```

Restart Pi or run `/reload`. Use the Git URL above: **`npm:pi-subagents` is a different project.**

<details>
<summary>Try it once without installing, or use a local checkout</summary>

From your project directory, choose one of these for a single Pi invocation without changing
your settings:

```bash
pi -e git:github.com/jordanmessina/pi-subagents
# Or, to try your local changes:
pi -e /absolute/path/to/pi-subagents/src/extension.ts
```

To keep using a checkout, run `pi install /absolute/path/to/pi-subagents`. Pi loads the
TypeScript directly. The extension doesn't require a build or install a global CLI command.

</details>

## Try this first

Open Pi in a project and paste this:

```text
Start two read-only subagents in parallel:
- startup: Find the main entry point and trace what runs at startup.
- tests: Identify which startup behaviors the test suite checks.

Ask both to cite files and line numbers. Compare their findings and
recommend one behavior to test next.
```

You'll see two live rows. When both finish, ask:

```text
Continue tests. Pass along your recommendation and ask it to sketch
the smallest useful regression test. Don't edit any files yet.
```

Or retrieve an answer without running the child again:

```text
Show me the saved result from startup, word for word.
```

`startup` and `tests` are names you chose, not built-in roles. Use a unique name for each
conversation you want to come back to.

## How it works

Your main Pi conversation is the **parent**. Each **child** starts with its own context window,
the task the parent sends, and the usual Pi project context. It doesn't get a copy of the
parent's transcript, so include any decisions, constraints, or examples it needs.

```text
                     In parallel                       Later
                  ┌─ startup ──► answer
Your Pi session ──┤
                  └─ tests ────► answer  · · ·  continue tests ──► new answer
```

| Tool                | What it does                                                                |
| ------------------- | --------------------------------------------------------------------------- |
| `subagent_start`    | Starts a named Pi session and returns the full answer and session identity. |
| `subagent_continue` | Reopens that session, asks a follow-up, and returns the new answer.         |
| `subagent_inspect`  | Shows what happened. Pass back a `ref` to fetch just that item.             |

**Parallel across sessions, one writer per session.** Pi can run independent calls together
in the same turn. Each call waits for its own child to exit. Wait for that call to return before
continuing the same child.

**The conversation persists, not the process.** A follow-up launches Pi against the same native
JSONL file, restoring the conversation and workspace. The original parent can be gone. There's
no registry, extra log, or background service. In-memory variables don't carry over.

## Live progress

![Pi shows one completed answer and a second child eight seconds into its run, seven of them in Bash.](assets/progress.png)

_`startup` has answered while `tests` is still running the suite. Captured in Pi with a local mock provider._

Each row shows the child's model, reasoning level, turns, tool calls, and reported usage. The
first clock is the total time for this request. After five seconds in a tool, you'll also see
**time in that tool** and **time since its last update**:

```text
● 0:38  bash · tool 0:31 · last update 0:02 ago
● 0:38  index_project · tool 0:31 · no updates yet
● 0:38  Waiting for model · last event 0:12 ago
```

The row tracks native Pi events, not screen refreshes. When no tool is active and Pi is quiet
for five seconds, it shows the age of the last event. If tools overlap, timing follows the first
one shown. A quiet tool isn't necessarily stuck, and `1 tool` means one call, not one item processed.

- **Press Ctrl+O** to expand a row (Pi's `app.tools.expand` binding). While running, see the full
  task, five recent tool labels, and a rolling draft. Thinking is a status, not reasoning text.
  Labels can include paths; the timer doesn't display commands or partial tool output.
- **After completion**, expand for the full Markdown answer, launch settings, and session path.
  `✓ Done` means the child answered. `⚠ 1 tool error` means a tool failed, even if the child
  recovered. `✓ Read` marks an inspection. The row shows when more pages are available.
- **Inside codemode**, a temporary widget shows up to five running children plus an overflow
  count. It disappears when they finish.

## Choosing a model and reasoning level

The parent can choose **both**, independently for each child. For example, ask Pi:

```text
Use a fast model with low reasoning to map the parser. Call it parser.
Then continue parser with your strongest coding model and high reasoning
and ask it to find an input that breaks the parser. Don't change files.
```

New children inherit the parent's model and reasoning unless specified. Follow-ups keep the
**child's** choices, even under a different parent. You can change either without starting over.
Use a `provider/model` available in your Pi setup. Pi adjusts reasoning to what the model supports.

## More ways to use it

**Get an independent second opinion**

```text
Give a new subagent the requirements and my proposed API, but not our
conclusions. Ask it for one realistic use case the design makes awkward.
```

**Review a change twice**

```text
Continue the reviewer that found the cache bug. Ask it to read the updated
code, check its original counterexample, and cite the test that now covers it.
```

**Keep the main conversation focused**

```text
Have a subagent trace every caller of loadConfig. Ask it to return only
the callers that would break if the return value were nullable, and why.
```

**Why just three tools?** Pi already knows how to run tools in parallel and save conversations.
The parent decides how to split the work. No agent profiles or workflow files are required. If
your team always reviews changes a particular way, put that convention in `AGENTS.md`.

## Reference

[Tool calls](#tool-calls) · [Run options](#run-options) · [CLI](#cli) · [Codemode](#codemode) ·
[TypeScript](#typescript-api) · [Storage](#session-storage) · [Limits](#safety-and-limits) · [Development](#development)

### Tool calls

`subagent_start` requires `name` and `prompt`. For example, to restrict a review to file reads
and searches:

```json
{
  "name": "startup",
  "prompt": "Trace the main entry point. Cite files and line numbers.",
  "model": "openai/gpt-6.3-astra",
  "thinking": "low",
  "tools": "read,grep,find,ls",
  "clean": true
}
```

`subagent_continue` needs only `session` and `prompt` for a child created with this version:

```json
{
  "session": "startup",
  "prompt": "Where would you validate configuration before the first side effect?"
}
```

Use a **unique name** or exact session ID in the selected session directory. Keep the returned
`sessionFile` for a different directory or an ambiguous name. A full path identifies the exact
session across the extension, CLI, and TypeScript API.

### Inspect what a child did

Starts and continuations already return the full answer. To check the evidence behind it,
call `subagent_inspect` with just the session:

```json
{ "session": "terra" }
```

`data.recent` lists the newest items first. Each preview has a **`ref`**, a type, and a size.
For example, a screenshot might look like this (some fields omitted):

```json
{
  "ref": "0e0d50d9",
  "tool": "read",
  "type": "image",
  "sourcePath": "captures/canvas.png",
  "preview": "image/png 1440×935",
  "sizeBytes": 239283,
  "estimatedTokens": 1200
}
```

Copy the ref back into the **same tool**. Don't construct it or add a `view`:

```json
{ "session": "terra", "ref": "0e0d50d9" }
```

That returns **one native image**, not its base64 as text. The same pattern retrieves text,
tool arguments, or recorded JSON such as edit details. An entry can produce several refs.
Image previews from `read` include `sourcePath` when available, so you can pick a screenshot
by filename without fetching pixels. Long paths show the end; use `callRef` for the full tool
arguments. Inspection never opens files mentioned by the child or recreates missing artifacts.

**Optional controls**

- Pass the `run` from a start or continuation to restrict any inspection to that invocation,
  even after later follow-ups. Omit it for the session. Refs are local to a session and use
  native entry IDs, not positions in a moving list.
- `filter` narrows discovery to `images`, `errors`, or an exact tool name. For example,
  `{ "session": "terra", "filter": "images", "limit": 1 }` finds the newest image without fetching it.
  Discovery skips empty `details: {}` previews so they don't hide errors. History keeps them.
- `view: "result"` reads saved final text. `view: "history"` reads sanitized entries in file
  order, including other branches. To inspect the entry behind a preview, use its `offset`
  with `view: "history", limit: 1` in the same scope. The default `summary` follows the active branch.
- For more, pass `nextOffset` as `offset` with the same arguments. `total`, zero-based `offset`
  and positive `limit` count preview items, history entries, or Unicode code points for text.
  Concatenate text pages without separators. Large JSON is paged as `type: "json-text"`;
  parse it after concatenating. An oversized history entry is marked `omitted`; use its
  individual refs or read the original native file locally.

**Sizes and limits.** `entrySizeBytes` measures the original JSONL row without its newline.
`sizeBytes` on a preview measures the selected content (decoded bytes for images). `totals`
counts entries, serialized bytes, calls, results, errors and images for the selected branch,
not just the visible page. `content` breaks down retrievable blocks by type. `estimatedTokens`
uses Pi's rough context heuristic (text length / 4, 1,200 per image), not provider billing.

Inspection text and JSON are capped at **50 KiB**. Discovery and history never attach images;
they omit image data, thinking and provider signatures. Only an explicit image ref can add a
native PNG, JPEG, GIF or WebP attachment (up to 5 MiB). Inspection reads a snapshot without
running the child or modifying the file. It doesn't check whether a child has finished.

### Run options

| Tool / API     | CLI                      | Meaning                                                                            |
| -------------- | ------------------------ | ---------------------------------------------------------------------------------- |
| `model`        | `--model PROVIDER/MODEL` | Choose the child's model.                                                          |
| `thinking`     | `--thinking LEVEL`       | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.                      |
| `cwd`          | `--cwd DIR`              | Workspace. Defaults to the parent's; a continuation rejects a different workspace. |
| `sessionDir`   | `--session-dir DIR`      | Directory for session storage or name/ID lookup.                                   |
| `tools`        | `--tools LIST`           | Explicit tool list, e.g. `read,grep,find,ls`.                                      |
| `tools: null`  | `--use-pi-tools`         | Leave tool selection to Pi.                                                        |
| `clean: true`  | `--clean`                | Disable discovery of extensions, MCP, skills, and prompt templates.                |
| `clean: false` | `--no-clean`             | Allow normal resource discovery.                                                   |

### Remembered tool settings

Fresh sessions default to `tools: null` and `clean: false`. On continuation, **omitted fields
keep the active branch's values**. Explicit changes persist. `tools: null` is not the same as
omitting `tools`: Pi 1.10 can restore its native session's tools, while Pi 1.1 can use startup
defaults. Pass an explicit list when selection matters.

For an older or externally created session with `settings: null`, supply **both** `tools` and
`clean` on its first continuation. For example:

```json
{
  "session": "/path/to/older-session.jsonl",
  "tools": "read,grep,find,ls",
  "clean": true,
  "prompt": "Review your earlier conclusions."
}
```

Pi records changes as `pi-subagents-settings` custom entries outside model context, in the
child's own JSONL. Settings can be saved before a task fails. Inspect before retrying. Running
plain `pi --session` directly does not apply this package's recorded flags.

### Results and errors

Starts and continuations return `name`, `sessionId`, `sessionFile`, `run`, `model`, `thinking`,
`settings`, `toolErrors`, and the entire final `text`. The extension reports usage through
Pi's tool accounting. CLI JSON and Node results include `usage` for this invocation only.

- **Execution failed:** the extension sets `isError` and returns `error` with known session
  identity. Nonzero exits, provider errors, truncated or incomplete answers, and follow-ups
  without a new answer are failures. An old answer is never substituted for a failed follow-up.
- **The child answered:** `toolErrors` counts failed native tool results from this invocation,
  including recovered errors. Zero doesn't prove the task succeeded. Ask for something you can
  check, such as the command run, its exit status, and the failing test names.

### CLI

The CLI works without installing the extension. From a checkout:

```bash
npm ci
npm run build

node dist/cli.js start cli-review --tools read,grep,find,ls --clean -- \
  'Trace how a CLI request reaches Pi. Cite file paths.'
node dist/cli.js continue cli-review --thinking high --text -- \
  'Which failure paths need better tests?'
node dist/cli.js result cli-review
node dist/cli.js inspect cli-review
node dist/cli.js history cli-review
```

For another project, use `node /path/to/pi-subagents/dist/cli.js` from that workspace, or pass
`--cwd`. `npm link` optionally exposes `pi-subagents` on your `PATH`. To skip the build during
development, use `npm run --silent cli -- start NAME --cwd DIR -- 'PROMPT'`.

| Command                          | Successful stdout                                    |
| -------------------------------- | ---------------------------------------------------- |
| `start NAME`, `continue SESSION` | One JSON result, or just the answer with `--text`.   |
| `result SESSION`                 | Plain text final answer.                             |
| `inspect SESSION`                | Same bounded tool previews as the extension summary. |
| `history SESSION`                | All raw native entries, including image data.        |

Failures exit nonzero with empty stdout and one JSON object on stderr, even with `--text`:

```json
{
  "sessionFile": "/path/to/session.jsonl",
  "sessionId": "session-id",
  "name": "cli-review",
  "error": { "name": "Error", "message": "The provider failed." }
}
```

Unknown identity fields are `null`. A known path may refer to a requested but missing file.

### Codemode

Ordinary parallel delegation needs no wrapper. If you're already writing a codemode script,
use `Promise.allSettled()` to handle each child independently. Check for `error` even on a
fulfilled promise:

```js
const jobs = ['startup', 'tests'].map((area) =>
  tools.subagent_start({
    name: `review-${area}`,
    prompt: `Review ${area}. Cite one concrete risk and its location.`,
    tools: 'read,grep,find,ls',
    clean: true,
  }),
);
for (const job of await Promise.allSettled(jobs)) {
  if (job.status === 'rejected') text({ error: job.reason.message });
  else if ('error' in job.value)
    text({ error: job.value.error, sessionFile: job.value.sessionFile });
  else text(job.value);
}
```

Use `tools.subagent_continue({ session, prompt })` for a follow-up or
`tools.subagent_inspect({ session, view: 'result' })` to read the saved answer.
For an explicit image ref, display the native block with `image()`. Don't print or return the
whole response: only this structured response includes the requested image's base64 data.

```js
const index = await tools.subagent_inspect({ session: 'terra', filter: 'images', limit: 1 });
const item = index.data?.recent[0];
if (item) {
  const shot = await tools.subagent_inspect({ session: 'terra', ref: item.ref });
  if (shot.image) image(shot.image);
  else text(shot.error);
}
```

### TypeScript API

From the root of a built checkout:

```ts
import { start, continueSession, readSession } from './dist/index.js';

const review = await start({
  name: 'api-review',
  prompt: 'Find the public API entry points.',
  tools: 'read,grep,find,ls',
  clean: true,
});
const followup = await continueSession(review.sessionFile, {
  prompt: 'Which entry points lack examples?',
});
console.log(followup.text, readSession(review.sessionFile).settings);
```

Both calls accept `signal: AbortSignal` and `onProgress: (snapshot: RunProgress) => void`.
Without a callback, the core skips JSON streaming. Await the promise for the final answer and
usage. Failures reject with `SubagentError`; `error.identity` carries known session details.
`failureResult(error)` produces the same error envelope as the CLI and extension.

`inspectSession()` and CLI `inspect` group bounded previews into `toolCalls`, `toolResults`
and `messages`. For the same newest-first index as the Pi tool, use `discover()` and
`retrieve()` from the package. Neither requires Pi at runtime:

```ts
const snapshot = readSession(review.sessionFile, { run: review.run });
const item = discover(snapshot, { filter: 'errors', limit: 1 }).data.recent[0];
if (item) console.log(retrieve(snapshot, item.ref).page.data);
```

`retrieve` keeps a selected image separate in `.image`. `readSession(sessionFile).messages`
contains the original active-branch messages; `.entries` includes all raw entries. Use
`result(sessionFile)` for the complete final answer without paging.

### Session storage

The extension uses the parent's session directory for the same workspace unless you pass
`sessionDir`. The CLI and API look for an explicit `sessionDir`, then `PI_CODING_AGENT_SESSION_DIR`,
then a matching parent `PI_SESSION_FILE`, then Pi's workspace directory under
`~/.pi/agent/sessions/` (respecting `PI_CODING_AGENT_DIR`). For custom storage outside the
parent's workspace, pass `sessionDir` explicitly. `PI_SUBAGENT_PI` overrides the executable.

### Safety and limits

- **One writer per session.** Wait for a call to return before continuing that session, including
  from another parent, the CLI, or interactive Pi. There is no lock. After an external timeout,
  confirm the original writer has stopped before retrying.
- **Separate conversations aren't sandboxes.** Children share filesystem permissions and
  credentials. `clean` doesn't disable explicitly loaded extensions, context files, or settings.
  Use separate worktrees for concurrent edits and don't broaden tool access without permission.
- **Cancellation stops work, not its effects.** Cancellation and parent shutdown abort owned child
  work. The CLI forwards interrupt signals. The core waits for exit and forces termination after
  a short grace period. There's no built-in timeout or concurrency cap.
- **Host limits still apply.** Unlike inspection, starts and continuations return unabridged
  answers and errors. Ask for concise results. CLI `history` can contain sensitive screenshots
  and large outputs; filter locally before sending anything to a model. Pi's Bash tool and
  codemode have their own output budgets.
- **Streaming is for display.** JSON/RPC clients may see partial updates. Drafts and recent tool
  labels aren't saved in the parent's final tool details. Only a successful process exit and a new,
  valid answer in native history establish completion.

## Development

```bash
npm ci
npm run check       # Formatting, strict TypeScript, build, and tests
npm run format      # Format source, tests, and docs
npm pack --dry-run  # Inspect the distribution
```

The [extension](src/extension.ts), [CLI](src/cli.ts), and [TypeScript API](src/index.ts) share
[one core](src/core.ts) for launching Pi and reading sessions. See [progress parsing](src/progress.ts),
[terminal rendering](src/tui.ts), and the [settings recorder](src/settings.ts) for the rest.

Tested with Pi 1.1.0 and 1.10.0. The [tests](test/) exercise Pi's loader and terminal renderer
with a fake child executable, so no provider credentials or model calls are needed. Pi supplies
the extension's peer dependencies. The compiled CLI and core use only Node.js at runtime.
