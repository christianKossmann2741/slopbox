import type { Engine } from './engine';
import type { GameSlots, ModuleRecord } from './modules';

/**
 * The saved game: what makes a world come back as it was left, rather than as
 * it was built.
 *
 * Loading a world runs every module again from its code, so anything that
 * happened during play is gone unless a module asked for it to be kept. A
 * module keeps things in `ctx.saved`; this class gathers those, adds where the
 * player stands and what time it is, and puts it all back when the world is
 * next started. It also holds named snapshots of the same, which modules take
 * and return to through `ctx.game` (a save point, a quick save, a checkpoint).
 *
 * What is worth keeping is the module's decision, and so the AI's. Nothing
 * here guesses at it.
 */

/** The game at one moment. */
export interface GameState {
  savedAt: string;
  /** The game clock, so that anything running on it (a day and night cycle) carries on from the same hour. */
  time: number;
  player: { position: [number, number, number]; yaw: number; pitch: number };
  /** Each module's `ctx.saved`, by module id. */
  modules: Record<string, unknown>;
}

/** Everything stored for a world: the game as it stands, and the snapshots taken in it. */
export interface GameProgress {
  version: 1;
  current: GameState | null;
  slots: Record<string, GameState>;
}

const DEFAULT_SLOT = 'quick';
const MAX_SLOTS = 24;
const MAX_SLOT_NAME = 40;

function isState(value: unknown): value is GameState {
  const state = value as GameState;
  return (
    typeof state === 'object' &&
    state !== null &&
    typeof state.modules === 'object' &&
    state.modules !== null &&
    Array.isArray(state.player?.position) &&
    state.player.position.length === 3 &&
    state.player.position.every((n) => Number.isFinite(n))
  );
}

export class SaveGame implements GameSlots {
  /** Stores the progress on the server. Set by whoever owns the connection. */
  persist: (progress: GameProgress) => Promise<unknown> = async () => {};
  /** Starts a list of modules, reporting the ones that fail. */
  runModules: (records: ModuleRecord[]) => Promise<void> = async () => {};
  /** Told what happened, in words for the player. */
  announce: (text: string, isError?: boolean) => void = () => {};

  private snapshots = new Map<string, GameState>();
  /** Above zero while modules are being started or stopped as a whole: no time to take a picture of the game. */
  private changing = 0;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private engine: Engine) {
    engine.modules.game = this;
  }

  /** Whether the game is in a state worth storing (not halfway through loading). */
  get steady() {
    return this.changing === 0;
  }

  /**
   * Do something that swaps the world for another (load a save, empty it).
   * Nothing is stored while it runs, and whatever was already on its way to
   * the server has arrived before it starts, so the old world's game can
   * never be written into the new one.
   */
  async transition<T>(task: () => Promise<T>): Promise<T> {
    this.changing++;
    try {
      await this.pending;
      return await task();
    } finally {
      this.changing--;
    }
  }

  /** The game as it stands right now. */
  capture(): GameState {
    const { player } = this.engine;
    return {
      savedAt: new Date().toISOString(),
      time: this.engine.time,
      player: {
        position: [player.position.x, player.position.y, player.position.z],
        yaw: player.yaw,
        pitch: player.pitch,
      },
      modules: this.engine.modules.captureSaved(),
    };
  }

  /** Everything to store for this world. */
  progress(): GameProgress {
    return { version: 1, current: this.capture(), slots: Object.fromEntries(this.snapshots) };
  }

  /** Store the game as it stands. Does nothing while a world is being loaded. */
  store(): Promise<unknown> {
    if (!this.steady) return this.pending;
    const progress = this.progress();
    // One after the other, so an older picture can never land on top of a newer one.
    this.pending = this.pending.then(() => this.persist(progress)).catch((err) => console.warn('[void] could not store the saved game', err));
    return this.pending;
  }

  /**
   * Start a world: `run` loads its modules, which find their saved data
   * waiting, and the player is then put back where they stood.
   */
  async open(progress: unknown, run: () => Promise<void>) {
    const stored = progress as Partial<GameProgress> | null;
    this.snapshots.clear();
    for (const [name, state] of Object.entries(stored?.slots ?? {})) {
      if (isState(state)) this.snapshots.set(name, state);
    }
    await this.enter(isState(stored?.current) ? stored.current : null, run);
  }

  /** Forget everything: the world is being emptied. */
  forget() {
    this.snapshots.clear();
  }

  private async enter(state: GameState | null, run: () => Promise<void>) {
    this.changing++;
    try {
      this.engine.modules.restoreSaved(state?.modules);
      if (state && Number.isFinite(state.time)) this.engine.time = state.time;
      await run();
      if (state) {
        const { player } = this.engine;
        player.teleport(...state.player.position);
        if (Number.isFinite(state.player.yaw)) player.yaw = state.player.yaw;
        if (Number.isFinite(state.player.pitch)) player.pitch = state.player.pitch;
      }
    } finally {
      this.changing--;
    }
  }

  /** Stop every module and start them all again, with `state` as their saved data (or none). */
  private async reenter(state: GameState | null) {
    if (!this.steady) return;
    await this.transition(async () => {
      const { modules, player } = this.engine;
      const records = modules.records();
      modules.unloadAll();
      if (!state) {
        // Starting over: back to where a new game begins, unless a module says otherwise.
        player.spawn.set(0, 0, 0);
        player.teleport(0, 0, 0);
        player.yaw = 0;
        player.pitch = 0;
      }
      await this.enter(state, () => this.runModules(records));
    });
    await this.store();
  }

  // --- For modules: ctx.game ---------------------------------------------

  save(slot?: string) {
    const name = slotName(slot);
    if (!this.steady) throw new Error('ctx.game.save: the world is still loading');
    if (!this.snapshots.has(name) && this.snapshots.size >= MAX_SLOTS) {
      throw new Error(`ctx.game.save: there are already ${MAX_SLOTS} snapshots; reuse a name`);
    }
    this.snapshots.set(name, this.capture());
    void this.store();
  }

  load(slot?: string): boolean {
    const state = this.snapshots.get(slotName(slot));
    if (!state) return false;
    // Not from inside the module that asked: it is about to be stopped.
    setTimeout(() => {
      this.reenter(structuredClone(state)).catch((err) => this.announce(`Could not load the saved game: ${describe(err)}`, true));
    }, 0);
    return true;
  }

  slots() {
    return [...this.snapshots].map(([name, state]) => ({ name, savedAt: state.savedAt }));
  }

  restart() {
    setTimeout(() => {
      this.reenter(null).catch((err) => this.announce(`Could not start over: ${describe(err)}`, true));
    }, 0);
  }

  /** Start over, for the player's own command. Resolves once the world is running again. */
  startOver(): Promise<void> {
    return this.reenter(null);
  }
}

function slotName(slot: unknown): string {
  return (typeof slot === 'string' || typeof slot === 'number' ? String(slot) : '').trim().slice(0, MAX_SLOT_NAME) || DEFAULT_SLOT;
}

function describe(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
