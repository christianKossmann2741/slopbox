import type { ModelInfo } from '../server/models.ts';
import type { ClaudeCodeAccount, ClaudeCodeProfile } from '../server/claude-code.ts';
import type { Settings } from '../server/settings.ts';
import type { PlayerPose, SaveInfo, SaveResult } from '../server/store.ts';
import type { ModuleRecord } from './engine/modules';
import type { GameProgress } from './engine/savegame';

export type { ClaudeCodeAccount, ClaudeCodeProfile, ModelInfo, PlayerPose, SaveInfo, Settings };

/** Client for the game server: the live world, named saves, settings and the speed test. */

export interface WorldState {
  modules: ModuleRecord[];
  /** Name of the save this world was last saved to or loaded from. */
  name: string | null;
  slug: string | null;
  /** Changed since it was last saved or loaded. */
  dirty: boolean;
  /** The saved game: what the modules kept, where the player stood. `rev` marks which write it is. */
  state: (GameProgress & { rev?: string }) | null;
}

export interface SettingsState {
  settings: Settings;
  models: ModelInfo[];
  key: { variable: string; found: boolean };
  claudeCode: { profiles: ClaudeCodeProfile[] };
}

export interface ProbeResult {
  model: string;
  fast: boolean;
  firstTokenMs: number;
  firstTextMs: number | null;
  totalMs: number;
  outputTokens: number;
  tokensPerSecond: number | null;
}

async function request<T>(path: string, method = 'GET', body?: unknown, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }),
    ...init,
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    if (response.status === 401 && detail?.pair) throw new PairingNeeded(detail.error);
    if (response.status === 409 && detail?.stale) throw new StaleGame(detail.error);
    throw new Error(detail?.error ?? `The game server answered ${response.status}`);
  }
  return response.json();
}

/** The world has been played somewhere else since this page loaded it. */
export class StaleGame extends Error {}

/** This device reaches the game over the network and has not been paired with it yet. */
export class PairingNeeded extends Error {}

/** Pair this device using the code shown in the terminal on the computer running the game. */
export const pair = (code: string) => request<{ paired: boolean }>('/pair', 'POST', { code });

export const loadWorld = () => request<WorldState>('/world');
export const clearWorld = () => request<unknown>('/world', 'DELETE');

export const saveModule = (record: ModuleRecord) =>
  request<unknown>(`/world/modules/${encodeURIComponent(record.id)}`, 'PUT', {
    summary: record.summary,
    code: record.code,
  });

export const deleteModule = (id: string) => request<unknown>(`/world/modules/${encodeURIComponent(id)}`, 'DELETE');

export const listSaves = async () => (await request<{ saves: SaveInfo[] }>('/saves')).saves;

/**
 * Store the running game. `rev` is the mark of the game this page last read or
 * wrote; the answer is the new one. A browser lets a small request outlive
 * the page, which is what gets the last few seconds in when a tab is closed.
 */
export const saveState = async (progress: GameProgress, rev: string | null) => {
  const body = JSON.stringify({ ...progress, ...(rev ? { rev } : {}) });
  return (await request<{ rev: string | null }>('/world/state', 'PUT', body, { keepalive: body.length < 60_000 })).rev;
};

export const saveWorldAs = async (name: string, thumbnail: string, player: PlayerPose, state: GameProgress) =>
  (await request<{ save: SaveResult }>('/saves', 'POST', { name, thumbnail, player, state })).save;

export const loadSave = (slug: string) =>
  request<WorldState & { player: PlayerPose | null }>(`/saves/${encodeURIComponent(slug)}/load`, 'POST');

export const deleteSave = (slug: string) => request<unknown>(`/saves/${encodeURIComponent(slug)}`, 'DELETE');

export const thumbnailUrl = (save: SaveInfo) =>
  `/api/saves/${encodeURIComponent(save.slug)}/thumb?t=${encodeURIComponent(save.savedAt)}`;

export const loadSettings = () => request<SettingsState>('/settings');
export const updateSettings = (patch: Partial<Settings>) => request<SettingsState>('/settings', 'PUT', patch);

/** Who Claude Code is signed in as, with the profile currently chosen in settings. */
export const claudeCodeAccount = () => request<ClaudeCodeAccount>('/claude-code');

export const runProbe =() => request<ProbeResult>('/probe', 'POST');
