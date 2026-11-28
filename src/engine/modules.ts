import * as THREE from 'three';
import type { Environment, EnvSettings } from './environment';
import type { Input, InputEventType } from './input';
import type { BodyOptions, Physics } from './physics';
import type { Player } from './player';
import type { InteractOptions, Interactions } from './interact';
import type { GrabOptions, HoldOptions, Props } from './props';

/** A unit of AI-written world content: the body of `async function (ctx, THREE)`. */
export interface ModuleRecord {
  id: string;
  summary: string;
  code: string;
}

export type LoadResult = { ok: true } | { ok: false; error: string; keptPrevious: boolean };

export interface ModuleHost {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  player: Player;
  physics: Physics;
  input: Input;
  env: Environment;
  props: Props;
  interactions: Interactions;
  /** Parent element for per-module HUD overlays. */
  uiRoot: HTMLElement;
  toast: (text: string, seconds?: number) => void;
}

/** Snapshots of the whole game, for modules that build save points, quick saves and the like. */
export interface GameSlots {
  save(slot?: string): void;
  /** False if there is no such snapshot. Otherwise every module is started again with its data. */
  load(slot?: string): boolean;
  slots(): { name: string; savedAt: string }[];
  /** Start every module again with nothing saved. */
  restart(): void;
}

/** What one module may keep in a saved game, as JSON text. Generous for data, far too small for a scene object. */
const MAX_SAVED_CHARS = 512 * 1024;

interface Live {
  record: ModuleRecord;
  root: THREE.Group;
  updates: { fn: (dt: number, time: number) => void; strikes: number }[];
  /** Run before the module's saved data is read, so it can bring that data up to date. */
  savers: (() => void)[];
  disposers: (() => void)[];
  subscriptions: { name: string; fn: (data: unknown) => void }[];
  ui: HTMLElement | null;
  exports: unknown;
  errors: string[];
  disposed: boolean;
}

type ModuleFn = (ctx: unknown, three: typeof THREE) => Promise<unknown>;

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => ModuleFn;

const INIT_TIMEOUT_MS = 15000;
const MAX_STRIKES = 3;
const MAX_PENDING_ERRORS = 5;

const ADDONS: Record<string, () => Promise<unknown>> = {
  ImprovedNoise: () => import('three/addons/math/ImprovedNoise.js'),
  SimplexNoise: () => import('three/addons/math/SimplexNoise.js'),
  Sky: () => import('three/addons/objects/Sky.js'),
  BufferGeometryUtils: () => import('three/addons/utils/BufferGeometryUtils.js'),
  RoundedBoxGeometry: () => import('three/addons/geometries/RoundedBoxGeometry.js'),
  ConvexGeometry: () => import('three/addons/geometries/ConvexGeometry.js'),
  Reflector: () => import('three/addons/objects/Reflector.js'),
  Lensflare: () => import('three/addons/objects/Lensflare.js'),
};

function sourceName(id: string) {
  return `void-module/${id}.js`;
}

function compile(record: ModuleRecord): ModuleFn {
  // The sourceURL gives stack traces a recognisable file name, which is how
  // describeError() maps an error back to a line of the module.
  return new AsyncFunction('ctx', 'THREE', `${record.code}\n//# sourceURL=${sourceName(record.id)}`);
}

/** How many lines the function wrapper adds before the first line of module code. */
let lineOffset: number | null = null;
function wrapperLineOffset(): number {
  if (lineOffset !== null) return lineOffset;
  lineOffset = 2;
  try {
    const probe = new Function(`throw new Error('probe')\n//# sourceURL=${sourceName('line-probe')}`);
    probe();
  } catch (err) {
    const match = /void-module\/line-probe\.js:(\d+)/.exec((err as Error).stack ?? '');
    if (match) lineOffset = Number(match[1]) - 1;
  }
  return lineOffset;
}

/** Error text for the AI: the message plus the module line that raised it, when the stack reveals it. */
export function describeError(err: unknown, record?: ModuleRecord): string {
  const error = err instanceof Error ? err : new Error(typeof err === 'string' ? err : JSON.stringify(err));
  let text = `${error.name}: ${error.message}`;
  if (record && error.stack) {
    const escaped = sourceName(record.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`${escaped}:(\\d+):(\\d+)`).exec(error.stack);
    if (match) {
      const line = Number(match[1]) - wrapperLineOffset();
      const source = record.code.split('\n')[line - 1];
      if (source !== undefined) text += ` (line ${line}: \`${source.trim().slice(0, 160)}\`)`;
    }
  }
  return text;
}

function disposeObject(root: THREE.Object3D) {
  const seen = new Set<{ dispose: () => void }>();
  const release = (resource: unknown) => {
    const item = resource as { dispose?: () => void };
    if (item && typeof item.dispose === 'function' && !seen.has(item as { dispose: () => void })) {
      seen.add(item as { dispose: () => void });
      item.dispose();
    }
  };
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    release(mesh.geometry);
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const material of materials) {
      for (const value of Object.values(material)) {
        if ((value as THREE.Texture)?.isTexture) release(value);
      }
      const uniforms = (material as THREE.ShaderMaterial).uniforms;
      if (uniforms) {
        for (const uniform of Object.values(uniforms)) {
          if ((uniform?.value as THREE.Texture)?.isTexture) release(uniform.value);
        }
      }
      release(material);
    }
    if ((object as THREE.Light).isLight) release((object as THREE.DirectionalLight).shadow?.map);
  });
}

/**
 * Loads, runs, hot-swaps and unloads modules. A module only ever touches the
 * game through its `ctx`, and everything registered through `ctx` is tracked
 * here, which is what makes "remove the forest" or "redo the castle" clean.
 */
export class ModuleRuntime {
  private live = new Map<string, Live>();
  private order: string[] = [];
  private events = new Map<string, Set<(data: unknown) => void>>();
  private sharedState: Record<string, unknown> = {};
  /**
   * What each module keeps in the saved game: `ctx.saved`. It outlives the
   * module's own reloads, so progress survives an edit, and is replaced as a
   * whole when a saved game is loaded.
   */
  private saved = new Map<string, Record<string, unknown>>();
  /** Set by the game once it can take and restore snapshots. */
  game: GameSlots | null = null;
  private scratchCount = 0;
  private audioListener: THREE.AudioListener | null = null;
  private audioUsed = false;

  constructor(private host: ModuleHost) {
    host.physics.onCallbackError = (owner, err) => this.reportError(owner, err, 'contact handler');
    host.input.onListenerError = (owner, err) => this.reportError(owner, err, 'input handler');
    host.props.onError = (owner, err) => this.reportError(owner, err, 'prop handler');
    host.interactions.onError = (owner, err) => this.reportError(owner, err, 'interact handler');

    // Browsers keep audio suspended until the player interacts with the page.
    // Modules may set up sound long before that (on world load), so wake the
    // shared context on the first real input rather than leaving it to them.
    const wakeAudio = () => {
      if (!this.audioUsed) return;
      const context = THREE.AudioContext.getContext() as AudioContext;
      if (context.state === 'suspended') void context.resume().catch(() => {});
    };
    window.addEventListener('pointerdown', wakeAudio);
    window.addEventListener('keydown', wakeAudio);
  }

  list(): { id: string; summary: string }[] {
    return this.order.flatMap((id) => {
      const live = this.live.get(id);
      return live ? [{ id, summary: live.record.summary }] : [];
    });
  }

  get(id: string): ModuleRecord | null {
    return this.live.get(id)?.record ?? null;
  }

  /**
   * Run a module, replacing any module with the same id. If the new code fails
   * to compile or throws while starting up, the previous version (if any) is
   * kept, so a bad edit never deletes something the player already has.
   */
  async load(record: ModuleRecord): Promise<LoadResult> {
    let fn: ModuleFn;
    try {
      fn = compile(record);
    } catch (err) {
      return { ok: false, error: describeError(err), keptPrevious: this.live.has(record.id) };
    }

    const running = this.live.get(record.id);
    const previous = running?.record ?? null;
    // The outgoing version writes down where things stand, for the new one to pick up.
    if (running) this.runSavers(running);
    if (previous) this.dispose(record.id);
    else this.order.push(record.id);

    const error = await this.run(record, fn);
    if (error === null) return { ok: true };

    if (previous) {
      const restored = await this.run(previous, compile(previous));
      if (restored === null) return { ok: false, error, keptPrevious: true };
    }
    this.order = this.order.filter((id) => id !== record.id);
    return { ok: false, error, keptPrevious: false };
  }

  /** Take a module out of the world. What it had saved goes with it. */
  unload(id: string): boolean {
    if (!this.live.has(id)) return false;
    this.dispose(id);
    this.order = this.order.filter((other) => other !== id);
    this.saved.delete(id);
    return true;
  }

  /** Empty the world. Shared state and saved data go with it, so the next world starts clean. */
  unloadAll() {
    for (const id of [...this.order].reverse()) this.unload(id);
    this.sharedState = {};
    this.saved.clear();
  }

  /** The modules that are running, in the order they were made. */
  records(): ModuleRecord[] {
    return this.order.flatMap((id) => this.live.get(id)?.record ?? []);
  }

  /**
   * Everything the modules want kept, as plain data: each module is first
   * asked to bring its `ctx.saved` up to date. Data that cannot be stored is
   * left out and reported to the AI as an error in that module.
   */
  captureSaved(): Record<string, unknown> {
    for (const id of this.order) {
      const live = this.live.get(id);
      if (live) this.runSavers(live);
    }
    const out: Record<string, unknown> = {};
    for (const [id, data] of this.saved) {
      try {
        const text = JSON.stringify(data);
        if (text === undefined || text === '{}') continue;
        if (text.length > MAX_SAVED_CHARS) {
          throw new Error(
            `ctx.saved holds ${Math.round(text.length / 1024)} KB, which is too much to save. ` +
              'Keep plain values in it (numbers, strings, arrays), not scene objects.',
          );
        }
        out[id] = JSON.parse(text);
      } catch (err) {
        this.reportError(id, err, 'ctx.saved (it could not be saved)');
      }
    }
    return out;
  }

  /** Hand the modules the data from a saved game. Call it before loading them. */
  restoreSaved(data: Record<string, unknown> | null | undefined) {
    this.saved.clear();
    for (const [id, value] of Object.entries(data ?? {})) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
      this.saved.set(id, structuredClone(value) as Record<string, unknown>);
    }
  }

  private runSavers(live: Live) {
    for (const saver of live.savers) {
      try {
        saver();
      } catch (err) {
        this.reportError(live.record.id, err, 'onSave');
      }
    }
  }

  private savedFor(id: string): Record<string, unknown> {
    let data = this.saved.get(id);
    if (!data) this.saved.set(id, (data = {}));
    return data;
  }

  update(dt: number, time: number) {
    for (const id of this.order) {
      const live = this.live.get(id);
      if (!live) continue;
      this.runUpdates(live, dt, time);
    }
    // Scratch contexts from run_js are not in `order` but may still be mid-run.
    for (const live of this.live.values()) {
      if (live.record.id.startsWith('~')) this.runUpdates(live, dt, time);
    }
  }

  /** Runtime errors raised since the last call, per module. Reported to the AI once. */
  takeErrors(id?: string): { id: string; errors: string[] }[] {
    const out: { id: string; errors: string[] }[] = [];
    for (const live of this.live.values()) {
      if (id !== undefined && live.record.id !== id) continue;
      if (live.errors.length === 0) continue;
      out.push({ id: live.record.id, errors: live.errors });
      live.errors = [];
    }
    return out;
  }

  /** Run a one-off snippet with a throwaway ctx and return whatever it returns. */
  async evaluate(code: string): Promise<unknown> {
    const record: ModuleRecord = { id: `~run-${++this.scratchCount}`, summary: '', code };
    const fn = compile(record);
    const live = this.create(record);
    try {
      return await withTimeout(fn(this.makeContext(live), THREE), INIT_TIMEOUT_MS);
    } catch (err) {
      throw new Error(describeError(err, record));
    } finally {
      this.dispose(record.id);
    }
  }

  private requireGame(): GameSlots {
    if (!this.game) throw new Error('ctx.game is not available yet');
    return this.game;
  }

  private runUpdates(live: Live, dt: number, time: number) {
    for (const update of live.updates) {
      if (update.strikes >= MAX_STRIKES) continue;
      try {
        update.fn(dt, time);
        update.strikes = 0;
      } catch (err) {
        update.strikes++;
        const suffix = update.strikes >= MAX_STRIKES ? ' This update handler has been switched off.' : '';
        this.reportError(live.record.id, err, 'onUpdate', suffix);
      }
    }
  }

  private reportError(owner: string, err: unknown, where: string, suffix = '') {
    const live = this.live.get(owner);
    if (!live) return;
    const text = `in ${where}: ${describeError(err, live.record)}${suffix}`;
    console.warn(`[void] module "${owner}" ${text}`);
    const existing = live.errors.findIndex((e) => text.startsWith(e) || e.startsWith(text));
    if (existing >= 0) live.errors[existing] = text;
    else if (live.errors.length < MAX_PENDING_ERRORS) live.errors.push(text);
  }

  private create(record: ModuleRecord): Live {
    const root = new THREE.Group();
    root.name = `module:${record.id}`;
    root.userData.voidModule = record.id;
    this.host.scene.add(root);
    const live: Live = {
      record,
      root,
      updates: [],
      savers: [],
      disposers: [],
      subscriptions: [],
      ui: null,
      exports: null,
      errors: [],
      disposed: false,
    };
    this.live.set(record.id, live);
    return live;
  }

  /** Returns null on success, or the error text. On failure the module is fully torn down. */
  private async run(record: ModuleRecord, fn: ModuleFn): Promise<string | null> {
    const live = this.create(record);
    try {
      await withTimeout(fn(this.makeContext(live), THREE), INIT_TIMEOUT_MS);
      return null;
    } catch (err) {
      this.dispose(record.id);
      return describeError(err, record);
    }
  }

  private dispose(id: string) {
    const live = this.live.get(id);
    if (!live) return;
    live.disposed = true;
    for (const disposer of live.disposers.reverse()) {
      try {
        disposer();
      } catch (err) {
        console.warn(`[void] module "${id}" onDispose failed`, err);
      }
    }
    live.updates = [];
    live.savers = [];
    for (const { name, fn } of live.subscriptions) this.events.get(name)?.delete(fn);
    this.host.input.removeOwned(id);
    // Props before bodies: letting go of a carried object touches its body.
    this.host.props.removeOwned(id);
    this.host.interactions.removeOwned(id);
    this.host.physics.removeOwned(id);
    this.host.env.clear(id);
    live.ui?.remove();
    this.host.scene.remove(live.root);
    disposeObject(live.root);
    this.live.delete(id);
  }

  private makeContext(live: Live) {
    const { host } = this;
    const id = live.record.id;
    const runtime = this;
    const requireFn = (fn: unknown, what: string) => {
      if (typeof fn !== 'function') throw new TypeError(`${what} expects a function`);
    };
    const onInput = (type: InputEventType, code: string | null, fn: (value: unknown, e: Event) => void) => {
      requireFn(fn, `ctx.input ${type} handler`);
      if (!live.disposed) host.input.on(type, code, fn, id);
    };

    return {
      id,
      THREE,
      root: live.root,
      scene: host.scene,
      camera: host.camera,
      renderer: host.renderer,
      player: host.player,
      state: this.sharedState,
      /** This module's own data in the saved game. A one-off snippet gets a scrap that is thrown away. */
      saved: id.startsWith('~') ? {} : this.savedFor(id),
      /** Run just before the saved data is stored, to bring it up to date. */
      onSave(fn: () => void) {
        requireFn(fn, 'ctx.onSave');
        if (!live.disposed) live.savers.push(fn);
      },
      /** Snapshots of the whole game. */
      game: {
        save: (slot?: string) => runtime.requireGame().save(slot),
        load: (slot?: string) => runtime.requireGame().load(slot),
        slots: () => runtime.requireGame().slots(),
        restart: () => runtime.requireGame().restart(),
        /** What another module has saved (the live object), or null: for looking and for one-off fixes. */
        saved: (moduleId: string) => runtime.saved.get(moduleId) ?? null,
      },

      onUpdate(fn: (dt: number, time: number) => void) {
        requireFn(fn, 'ctx.onUpdate');
        if (!live.disposed) live.updates.push({ fn, strikes: 0 });
      },
      onDispose(fn: () => void) {
        requireFn(fn, 'ctx.onDispose');
        if (live.disposed) fn();
        else live.disposers.push(fn);
      },

      physics: {
        RAPIER: host.physics.RAPIER,
        world: host.physics.world,
        add: (object: THREE.Object3D, options?: BodyOptions) => host.physics.add(object, options, id),
        remove: (body: Parameters<Physics['remove']>[0]) => host.physics.remove(body),
        raycast: (origin: THREE.Vector3, direction: THREE.Vector3, maxDistance?: number) =>
          host.physics.raycast(origin, direction, maxDistance),
      },

      input: {
        get move() {
          return host.input.move;
        },
        get turn() {
          return host.input.turn;
        },
        get analog() {
          return host.input.analog;
        },
        label: (code: string) => host.input.label(code),
        isDown: (code: string) => host.input.isDown(code),
        isMouseDown: (button?: number) => host.input.isMouseDown(button),
        onKeyDown: (code: string | null, fn: (code: string, e: Event) => void) =>
          onInput('keydown', code, fn as (value: unknown, e: Event) => void),
        onKeyUp: (code: string | null, fn: (code: string, e: Event) => void) =>
          onInput('keyup', code, fn as (value: unknown, e: Event) => void),
        onMouseDown: (fn: (button: number, e: Event) => void) =>
          onInput('mousedown', null, fn as (value: unknown, e: Event) => void),
        onMouseUp: (fn: (button: number, e: Event) => void) =>
          onInput('mouseup', null, fn as (value: unknown, e: Event) => void),
        onWheel: (fn: (deltaY: number, e: Event) => void) =>
          onInput('wheel', null, fn as (value: unknown, e: Event) => void),
      },

      /** Put an object in the player's hand: a tool or weapon they carry and use. */
      hold: (object: THREE.Object3D, options: HoldOptions = {}) => {
        if (live.disposed) throw new Error('ctx.hold: this module has been unloaded');
        return host.props.hold(object, options, id);
      },
      /** Make a loose object something the player can pick up, carry and throw or use. */
      grabbable: (object: THREE.Object3D, options: GrabOptions = {}) => {
        if (live.disposed) throw new Error('ctx.grabbable: this module has been unloaded');
        return host.props.grabbable(object, options, id);
      },

      /** Make an object something the player operates by looking or pointing at it, or touching it. */
      interact: (object: THREE.Object3D, options: InteractOptions = {}) => {
        if (live.disposed) throw new Error('ctx.interact: this module has been unloaded');
        return host.interactions.add(object, options, id);
      },

      env: {
        set: (settings: EnvSettings) => {
          if (!live.disposed) host.env.set(id, settings);
        },
        sun: host.env.sun,
        ambient: host.env.ambient,
      },

      ui: {
        get el(): HTMLElement {
          if (!live.ui) {
            live.ui = document.createElement('div');
            live.ui.className = 'module-ui';
            live.ui.dataset.module = id;
            if (!live.disposed) host.uiRoot.append(live.ui);
          }
          return live.ui;
        },
        toast: (text: string, seconds?: number) => host.toast(String(text), seconds),
      },

      audio: {
        get context(): AudioContext {
          runtime.audioUsed = true;
          return THREE.AudioContext.getContext() as AudioContext;
        },
        get listener(): THREE.AudioListener {
          runtime.audioUsed = true;
          if (!runtime.audioListener) {
            runtime.audioListener = new THREE.AudioListener();
            host.camera.add(runtime.audioListener);
          }
          return runtime.audioListener;
        },
      },

      events: {
        on: (name: string, fn: (data: unknown) => void) => {
          requireFn(fn, 'ctx.events.on');
          if (live.disposed) return;
          let set = runtime.events.get(name);
          if (!set) runtime.events.set(name, (set = new Set()));
          set.add(fn);
          live.subscriptions.push({ name, fn });
        },
        emit: (name: string, data?: unknown) => {
          for (const fn of [...(runtime.events.get(name) ?? [])]) {
            try {
              fn(data);
            } catch (err) {
              console.warn(`[void] event "${name}" handler failed`, err);
            }
          }
        },
      },

      provide(api: unknown) {
        live.exports = api;
      },
      use: (moduleId: string) => runtime.live.get(moduleId)?.exports ?? null,

      async addon(name: string) {
        const load = ADDONS[name];
        if (!load) throw new Error(`Unknown addon "${name}". Available: ${Object.keys(ADDONS).join(', ')}`);
        return load();
      },
    };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Module start-up did not finish within ${ms / 1000}s (an await that never resolves?)`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
