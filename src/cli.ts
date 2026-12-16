#!/usr/bin/env node
import {
  continueSession,
  failureResult,
  inspectSession,
  isThinkingLevel,
  readSession,
  result,
  start,
  type RunOptions,
} from './core.ts';

const help = `Usage:
  pi-subagents start NAME [options] -- "PROMPT"
  pi-subagents continue SESSION [options] -- "PROMPT"
  pi-subagents result SESSION [--cwd DIR] [--session-dir DIR]
  pi-subagents inspect SESSION [--cwd DIR] [--session-dir DIR]
  pi-subagents history SESSION [--cwd DIR] [--session-dir DIR]

Options: --model PROVIDER/MODEL --thinking LEVEL --cwd DIR --session-dir DIR
         --tools LIST | --use-pi-tools    --clean | --no-clean    --text

Continuations reuse recorded tools/clean. Specify both for older sessions without settings.
--use-pi-tools leaves tool selection to Pi, which may restore the native session's tools.

start/continue block until Pi exits. Output: start/continue = JSON (--text = text),
result = plain text, inspect = JSON object, history = JSON array.
Failures write one JSON error object to stderr and exit nonzero (also with --text).
SESSION is a path, exact ID, or unique name. Never run two writers on the same session concurrently.`;

async function main(argv: string[], signal: AbortSignal): Promise<void> {
  const [command, ref, ...args] = argv;
  if (!command || command === '--help' || command === '-h') {
    console.log(help);
    return;
  }
  if (!['start', 'continue', 'result', 'inspect', 'history'].includes(command)) {
    throw new Error(`Unknown command: ${command}\n${help}`);
  }
  if (!ref || ref.startsWith('-'))
    throw new Error(`Missing ${command === 'start' ? 'name' : 'session'}.\n${help}`);
  const options: Omit<RunOptions, 'prompt'> = { signal };
  let textOnly = false;
  while (args.length && args[0] !== '--') {
    const flag = args.shift()!;
    if (flag === '--clean' || flag === '--no-clean') options.clean = flag === '--clean';
    else if (flag === '--use-pi-tools') options.tools = null;
    else if (flag === '--text') textOnly = true;
    else {
      const keys = {
        '--cwd': 'cwd',
        '--session-dir': 'sessionDir',
        '--model': 'model',
        '--thinking': 'thinking',
        '--tools': 'tools',
      } as const;
      const key = keys[flag as keyof typeof keys];
      if (!key || !args.length || args[0]?.startsWith('--'))
        throw new Error(`Unknown option or missing value: ${flag}`);
      const value = args.shift()!;
      if (key === 'thinking') {
        if (!isThinkingLevel(value)) throw new Error(`Invalid thinking level: ${value}`);
        options.thinking = value;
      } else options[key] = value;
    }
  }
  if (args[0] === '--') args.shift();
  if (command === 'start' || command === 'continue') {
    if (args.length !== 1)
      throw new Error(
        `Use: ${command} ${command === 'start' ? 'NAME' : 'SESSION'} [options] -- "PROMPT"`,
      );
    const response =
      command === 'start'
        ? await start({ name: ref, prompt: args[0]!, ...options })
        : await continueSession(ref, { prompt: args[0]!, ...options });
    if (textOnly) process.stdout.write(response.text);
    else console.log(JSON.stringify(response));
  } else {
    if (args.length) throw new Error(`${command} does not accept a prompt.`);
    if (command === 'result') process.stdout.write(result(ref, options));
    else if (command === 'inspect')
      console.log(JSON.stringify(inspectSession(ref, options), null, 2));
    else console.log(JSON.stringify(readSession(ref, options).entries, null, 2));
  }
}

const controller = new AbortController();
let interrupted: NodeJS.Signals | undefined;
const interrupt = (signal: NodeJS.Signals) => {
  interrupted = signal;
  controller.abort(new Error(`Subagent cancelled by ${signal}.`));
};
const onInterrupt = () => interrupt('SIGINT');
const onTerminate = () => interrupt('SIGTERM');
process.on('SIGINT', onInterrupt);
process.on('SIGTERM', onTerminate);
try {
  await main(process.argv.slice(2), controller.signal);
} catch (error) {
  console.error(JSON.stringify(failureResult(error)));
  process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : 1;
} finally {
  process.off('SIGINT', onInterrupt);
  process.off('SIGTERM', onTerminate);
}
