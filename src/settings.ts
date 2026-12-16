import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export type SessionSettings = {
  tools: string | null;
  clean: boolean;
};

export const settingsKey = 'pi-subagents-settings';

/** Validate both caller input and native custom entries before building any Pi argv. */
export function parseSettings(value: unknown): SessionSettings {
  const { tools, clean } = (value ?? {}) as Partial<SessionSettings>;
  if (
    typeof clean !== 'boolean' ||
    (tools !== null && (typeof tools !== 'string' || !tools.split(',').some((t) => t.trim())))
  ) {
    throw new Error('Expected clean (boolean) and tools (nonempty Pi tool list or null).');
  }
  return { tools, clean };
}

/** Loaded explicitly in the child only when the selection changes. Pi remains the sole writer. */
export default function recordSettings(pi: ExtensionAPI): void {
  pi.registerFlag(settingsKey, { type: 'string', description: 'Record subagent launch settings' });
  pi.on('session_start', () => {
    const flag = pi.getFlag(settingsKey);
    if (typeof flag === 'string') pi.appendEntry(settingsKey, parseSettings(JSON.parse(flag)));
  });
}
