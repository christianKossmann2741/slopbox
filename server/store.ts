import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Worlds on disk. A world is a folder holding one .js file per module plus a
 * manifest with their order and summaries. Plain files on purpose, so a world
 * can be read, edited, copied and versioned by hand.
 *
 * There is one live world (the one being played, written on every change) and
 * any number of named saves, which are copies of it taken on request.
 *
 * Next to the modules a world may keep `state.json`: the saved game. That is
 * the data modules asked to have kept (money, what was unlocked, where things
 * are), where the player stood, and any snapshots taken along the way. The
 * game writes and reads it; here it is only stored.
 */
export interface ModuleRecord {
  id: string;
  summary: string;
  code: string;
}

/** Where the player stood, so a loaded save puts them back there. */
export interface PlayerPose {
  position: [number, number, number];
  yaw: number;
  pitch: number;
}

interface Manifest {
  modules: { id: string; summary: string }[];
  /** Name of the save this world was last saved to or loaded from. */
  name?: string | null;
  slug?: string | null;
  /** Live world only: changed since it was last saved or loaded. */
  dirty?: boolean;
  /** Saves only. */
  savedAt?: string;
  player?: PlayerPose | null;
}

export interface WorldInfo {
  name: string | null;
  slug: string | null;
  dirty: boolean;
}

export interface SaveInfo {
  slug: string;
  name: string;
  savedAt: string;
  modules: number;
  hasThumbnail: boolean;
}

/** A save just made, with the new mark of the live world's game. */
export type SaveResult = SaveInfo & { rev: string | null };

/**
 * The saved game, as the browser hands it over. Its insides are the game's
 * business, except `rev`: a mark that changes with every write, so that a page
 * which loaded the game a while ago cannot overwrite what has been played
 * somewhere else since (the headset, another tab).
 */
export type GameProgress = Record<string, unknown> & { rev?: string };

/** Someone else has stored a newer game than the one this page started from. */
export class StaleGame extends Error {}

const STATE = 'state.json';
const MAX_STATE_BYTES = 8 * 1024 * 1024;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const THUMBNAIL = 'thumb.jpg';
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

export function isValidModuleId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

/** Folder name for a save: "My Tron Arena!" becomes "my-tron-arena". */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return slug || 'world';
}

function isPose(value: unknown): value is PlayerPose {
  const pose = value as PlayerPose;
  return (
    typeof pose === 'object' &&
    pose !== null &&
    Array.isArray(pose.position) &&
    pose.position.length === 3 &&
    pose.position.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
    Number.isFinite(pose.yaw) &&
    Number.isFinite(pose.pitch)
  );
}

function isProgress(value: unknown): value is GameProgress {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readState(dir: string): Promise<GameProgress | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(dir, STATE), 'utf8'));
    return isProgress(parsed) ? parsed : null;
  } catch {
    // Missing or unreadable: the world simply starts without a saved game.
    return null;
  }
}

async function writeState(dir: string, state: GameProgress | null): Promise<string | null> {
  if (state === null) {
    await fs.rm(path.join(dir, STATE), { force: true });
    return null;
  }
  const rev = randomUUID();
  const text = JSON.stringify({ ...state, rev });
  if (text.length > MAX_STATE_BYTES) throw new Error('The saved game is too large to store');
  await fs.mkdir(dir, { recursive: true });
  // Written beside and moved into place, so a crash mid-write cannot leave half a file.
  const temporary = path.join(dir, `${STATE}.tmp`);
  await fs.writeFile(temporary, text);
  await fs.rename(temporary, path.join(dir, STATE));
  return rev;
}

async function readManifest(dir: string): Promise<Manifest> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
    if (Array.isArray(parsed?.modules)) return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return { modules: [] };
}

async function writeManifest(dir: string, manifest: Manifest) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

async function readModules(dir: string, manifest: Manifest): Promise<ModuleRecord[]> {
  const records: ModuleRecord[] = [];
  for (const entry of manifest.modules) {
    if (!isValidModuleId(entry.id)) continue;
    try {
      const code = await fs.readFile(path.join(dir, `${entry.id}.js`), 'utf8');
      records.push({ id: entry.id, summary: entry.summary ?? '', code });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return records;
}

export class WorldStore {
  private liveDir: string;
  private savesDir: string;
  /** Serializes writes so two operations cannot interleave their manifest updates. */
  private queue: Promise<unknown> = Promise.resolve();

  /** `dataDir` holds `worlds/default` (the live world) and `saves/`. */
  constructor(dataDir: string) {
    this.liveDir = path.join(dataDir, 'worlds', 'default');
    this.savesDir = path.join(dataDir, 'saves');
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private saveDir(slug: string) {
    if (!isValidModuleId(slug)) throw new Error('Invalid save name');
    return path.join(this.savesDir, slug);
  }

  // --- The live world ----------------------------------------------------

  async list(): Promise<{ modules: ModuleRecord[]; info: WorldInfo; state: GameProgress | null }> {
    const manifest = await readManifest(this.liveDir);
    return {
      modules: await readModules(this.liveDir, manifest),
      info: { name: manifest.name ?? null, slug: manifest.slug ?? null, dirty: manifest.dirty ?? false },
      state: await readState(this.liveDir),
    };
  }

  /**
   * Keep the running game's saved data, and return its new mark. It is
   * progress, not building, so the world does not count as changed. Refused
   * with StaleGame when the stored game is not the one this page started from.
   */
  saveState(state: unknown): Promise<string | null> {
    return this.enqueue(async () => {
      if (!isProgress(state)) throw new Error('The saved game must be an object');
      const stored = await readState(this.liveDir);
      if ((stored?.rev ?? null) !== (state.rev ?? null)) throw new StaleGame('This world has been played somewhere else since');
      return writeState(this.liveDir, state);
    });
  }

  save(record: ModuleRecord): Promise<void> {
    return this.enqueue(async () => {
      await fs.mkdir(this.liveDir, { recursive: true });
      await fs.writeFile(path.join(this.liveDir, `${record.id}.js`), record.code);
      const manifest = await readManifest(this.liveDir);
      const existing = manifest.modules.find((m) => m.id === record.id);
      if (existing) existing.summary = record.summary;
      else manifest.modules.push({ id: record.id, summary: record.summary });
      manifest.dirty = true;
      await writeManifest(this.liveDir, manifest);
    });
  }

  remove(id: string): Promise<void> {
    return this.enqueue(async () => {
      const manifest = await readManifest(this.liveDir);
      manifest.modules = manifest.modules.filter((m) => m.id !== id);
      manifest.dirty = true;
      await writeManifest(this.liveDir, manifest);
      await fs.rm(path.join(this.liveDir, `${id}.js`), { force: true });
    });
  }

  /** Back to the empty void. Saves are not touched. */
  clear(): Promise<void> {
    return this.enqueue(() => this.replaceLive([], { modules: [] }, null));
  }

  private async replaceLive(records: ModuleRecord[], manifest: Manifest, state: GameProgress | null) {
    const old = await readManifest(this.liveDir);
    for (const entry of old.modules) {
      if (isValidModuleId(entry.id)) await fs.rm(path.join(this.liveDir, `${entry.id}.js`), { force: true });
    }
    await fs.mkdir(this.liveDir, { recursive: true });
    for (const record of records) await fs.writeFile(path.join(this.liveDir, `${record.id}.js`), record.code);
    await writeState(this.liveDir, state);
    await writeManifest(this.liveDir, manifest);
  }

  // --- Named saves -------------------------------------------------------

  async saves(): Promise<SaveInfo[]> {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(this.savesDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const out: SaveInfo[] = [];
    for (const slug of entries) {
      if (!isValidModuleId(slug)) continue;
      const dir = path.join(this.savesDir, slug);
      try {
        const manifest = await readManifest(dir);
        if (!manifest.savedAt) continue; // not a save folder
        out.push({
          slug,
          name: manifest.name || slug,
          savedAt: manifest.savedAt,
          modules: manifest.modules.length,
          hasThumbnail: await fs.access(path.join(dir, THUMBNAIL)).then(
            () => true,
            () => false,
          ),
        });
      } catch {
        // An unreadable folder is simply not listed.
      }
    }
    return out.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  /**
   * Copy the live world into a save called `name`, replacing a save of the same
   * name. `state` is the game as it stands this moment; without one, the last
   * state the live world stored is what goes into the save.
   */
  saveAs(name: string, extras: { thumbnail?: unknown; player?: unknown; state?: unknown }): Promise<SaveResult> {
    return this.enqueue(async () => {
      const cleanName = name.trim().replace(/\s+/g, ' ').slice(0, 60);
      if (!cleanName) throw new Error('Give the world a name first');
      const slug = slugify(cleanName);
      const dir = this.saveDir(slug);
      const live = await readManifest(this.liveDir);
      const records = await readModules(this.liveDir, live);
      const savedAt = new Date().toISOString();
      // Saving by name is the player's own decision, so it is not held to the mark.
      if (isProgress(extras.state)) await writeState(this.liveDir, extras.state);
      const state = await readState(this.liveDir);

      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
      for (const record of records) await fs.writeFile(path.join(dir, `${record.id}.js`), record.code);
      await writeState(dir, state);

      let hasThumbnail = false;
      if (typeof extras.thumbnail === 'string' && extras.thumbnail.length > 0) {
        const bytes = Buffer.from(extras.thumbnail, 'base64');
        if (bytes.length > 0 && bytes.length <= MAX_THUMBNAIL_BYTES) {
          await fs.writeFile(path.join(dir, THUMBNAIL), bytes);
          hasThumbnail = true;
        }
      }

      await writeManifest(dir, {
        name: cleanName,
        savedAt,
        player: isPose(extras.player) ? extras.player : null,
        modules: records.map((r) => ({ id: r.id, summary: r.summary })),
      });
      await writeManifest(this.liveDir, { ...live, name: cleanName, slug, dirty: false });
      return { slug, name: cleanName, savedAt, modules: records.length, hasThumbnail, rev: state?.rev ?? null };
    });
  }

  /** Replace the live world with a copy of a save. */
  loadSave(
    slug: string,
  ): Promise<{ modules: ModuleRecord[]; info: WorldInfo; player: PlayerPose | null; state: GameProgress | null }> {
    return this.enqueue(async () => {
      const dir = this.saveDir(slug);
      const manifest = await readManifest(dir);
      if (!manifest.savedAt) throw new Error('That save no longer exists');
      const records = await readModules(dir, manifest);
      const state = await readState(dir);
      const info: WorldInfo = { name: manifest.name || slug, slug, dirty: false };
      await this.replaceLive(
        records,
        {
          modules: records.map((r) => ({ id: r.id, summary: r.summary })),
          ...info,
        },
        state,
      );
      return {
        modules: records,
        info,
        player: isPose(manifest.player) ? manifest.player : null,
        // Read back, because the live copy carries a mark of its own.
        state: await readState(this.liveDir),
      };
    });
  }

  deleteSave(slug: string): Promise<void> {
    return this.enqueue(async () => {
      await fs.rm(this.saveDir(slug), { recursive: true, force: true });
      const live = await readManifest(this.liveDir);
      // The live world keeps its name but is no longer backed by a save.
      if (live.slug === slug) await writeManifest(this.liveDir, { ...live, slug: null, dirty: true });
    });
  }

  async thumbnail(slug: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(path.join(this.saveDir(slug), THUMBNAIL));
    } catch {
      return null;
    }
  }
}
