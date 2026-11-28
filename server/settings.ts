import fs from 'node:fs/promises';
import path from 'node:path';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export const BACKENDS = ['api', 'claude-code'] as const;
export type Backend = (typeof BACKENDS)[number];

/** Everything the settings page can change. Saved as one small JSON file. */
export interface Settings {
  /**
   * Where the AI runs: the Anthropic API with an API key (paid per use), or
   * Claude Code on this machine, which uses its own login and so a Claude plan.
   */
  backend: Backend;
  /** Claude Code profile folder to use; empty means its default (~/.claude). */
  claudeConfigDir: string;
  /** Model the in-game AI runs on. */
  model: string;
  effort: Effort;
  /** Faster output at a higher price, on models that offer it. */
  fast: boolean;
  /** Split big scenes into parts that are written at the same time. */
  parallel: boolean;
  /** Model for those parts; empty means the same as `model`. */
  builderModel: string;
  /** Let the AI take screenshots to check its own work. */
  selfCheck: boolean;
  /** Show how long each request took, and roughly what it cost. */
  showTimings: boolean;
  /** Multiplier on the built-in mouse-look speed. */
  mouseSensitivity: number;
  /** Vertical field of view, in degrees. */
  fov: number;
  /** Language spoken to the AI in VR, as a Whisper code ("en"), or "auto". */
  voiceLanguage: string;
  /** VR: degrees per second the right stick turns the player. */
  vrTurnSpeed: number;
  /** VR: resolution relative to the headset's recommended size. Lower is faster. */
  vrRenderScale: number;
  /** VR: whether the sun casts shadows. Off is noticeably faster on a standalone headset. */
  vrShadows: boolean;
}

const MODEL_ID = /^[a-z0-9][a-z0-9.@:_-]{2,80}$/i;

function isEffort(value: unknown): value is Effort {
  return (EFFORTS as readonly unknown[]).includes(value);
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/** Starting values. Environment variables set the AI ones until the player changes them. */
export function defaultSettings(env: Record<string, string | undefined>): Settings {
  return {
    backend: env.VOID_BACKEND === 'claude-code' ? 'claude-code' : 'api',
    claudeConfigDir: '',
    model: env.VOID_MODEL && MODEL_ID.test(env.VOID_MODEL) ? env.VOID_MODEL : 'claude-opus-5-5',
    effort: isEffort(env.VOID_EFFORT) ? env.VOID_EFFORT : 'medium',
    fast: env.VOID_FAST === '1' || env.VOID_FAST === 'true',
    parallel: true,
    builderModel: '',
    selfCheck: true,
    showTimings: true,
    mouseSensitivity: 1,
    fov: 75,
    voiceLanguage: 'en',
    vrTurnSpeed: 100,
    vrRenderScale: 1,
    vrShadows: true,
  };
}

/** Take whatever arrived (a saved file, a request body) and keep only valid values. */
function sanitize(input: unknown, base: Settings): Settings {
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const bool = (key: keyof Settings) => (typeof raw[key] === 'boolean' ? (raw[key] as boolean) : (base[key] as boolean));
  const model = typeof raw.model === 'string' && MODEL_ID.test(raw.model.trim()) ? raw.model.trim() : base.model;
  const builder =
    typeof raw.builderModel === 'string' && (raw.builderModel === '' || MODEL_ID.test(raw.builderModel.trim()))
      ? raw.builderModel.trim()
      : base.builderModel;
  const configDir =
    typeof raw.claudeConfigDir === 'string' && raw.claudeConfigDir.length <= 400 && !raw.claudeConfigDir.includes('\0')
      ? raw.claudeConfigDir.trim()
      : base.claudeConfigDir;
  return {
    backend: (BACKENDS as readonly unknown[]).includes(raw.backend) ? (raw.backend as Backend) : base.backend,
    claudeConfigDir: configDir,
    model,
    effort: isEffort(raw.effort) ? raw.effort : base.effort,
    fast: bool('fast'),
    parallel: bool('parallel'),
    builderModel: builder,
    selfCheck: bool('selfCheck'),
    showTimings: bool('showTimings'),
    mouseSensitivity: clamp(raw.mouseSensitivity, 0.2, 3, base.mouseSensitivity),
    fov: clamp(raw.fov, 50, 110, base.fov),
    voiceLanguage:
      typeof raw.voiceLanguage === 'string' && /^(auto|[a-z]{2,3})$/.test(raw.voiceLanguage) ? raw.voiceLanguage : base.voiceLanguage,
    vrTurnSpeed: clamp(raw.vrTurnSpeed, 30, 240, base.vrTurnSpeed),
    vrRenderScale: clamp(raw.vrRenderScale, 0.5, 1.5, base.vrRenderScale),
    vrShadows: bool('vrShadows'),
  };
}

export class SettingsStore {
  private current: Settings | null = null;

  constructor(
    private file: string,
    private defaults: Settings,
  ) {}

  async get(): Promise<Settings> {
    if (this.current) return this.current;
    let saved: unknown = null;
    try {
      saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (err) {
      // A missing or unreadable file just means "nothing chosen yet".
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[void] ignoring ${this.file}:`, err);
    }
    this.current = sanitize(saved, this.defaults);
    return this.current;
  }

  async update(patch: unknown): Promise<Settings> {
    this.current = sanitize(patch, await this.get());
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(this.current, null, 2) + '\n');
    return this.current;
  }
}
