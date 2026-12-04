import { claudeCodeHere } from './claudeCode';
import { aiBackend } from './prefs';
import type { Vault } from './vault';

export type AiConfig =
  | { backend: 'api'; apiKey: string; model: string }
  /** `token` is optional: from `claude setup-token`, handed only to the `claude` command. */
  | { backend: 'claude-code'; model: string; token: string };

export const DEFAULT_MODEL = 'claude-opus-5-5';

/** What the AI helpers run with on this device, or null when nothing is set up yet. */
export function aiConfig(vault: Vault): AiConfig | null {
  const model = vault.getSetting('aiModel') || DEFAULT_MODEL;
  if (claudeCodeHere && aiBackend() === 'claude-code') return { backend: 'claude-code', model, token: vault.getSetting('claudeCodeToken') };
  const apiKey = vault.getSetting('anthropicKey');
  return apiKey ? { backend: 'api', apiKey, model } : null;
}
