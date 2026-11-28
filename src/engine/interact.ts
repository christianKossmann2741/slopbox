import * as THREE from 'three';
import type { Input } from './input';
import type { Physics } from './physics';
import type { Player } from './player';

/**
 * Things in the world the player operates: doors, buttons, levers, chests,
 * characters to talk to.
 *
 * A module says "this object can be interacted with" and what should happen.
 * How the player does it is settled here, once, for both ways of playing:
 *
 * - on a screen: look at it (it must be under the crosshair and in range) and
 *   press E;
 * - in VR: point the right hand's beam at it and press B, or pull the trigger
 *   if that hand is not holding something of its own to fire; or simply touch
 *   it with either hand.
 *
 * A short hint naming the right button appears while something is in reach.
 */

export interface InteractOptions {
  /** What doing it does, for the hint: "Open", "Pull the lever". */
  text?: string;
  /** How far away it can be operated from, in metres. Default 4. */
  range?: number;
  /** Whether touching it with a hand in VR operates it too. Default true. */
  touch?: boolean;
  /** Called when the player operates it; `hand` is the hand that touched it, else null. */
  onSelect?: (hand: 'left' | 'right' | null) => void;
  /** Called with true when the player starts pointing at it, false when they stop. */
  onHover?: (hovering: boolean) => void;
}

export interface InteractHandle {
  /** Whether the player is pointing at it right now. */
  readonly hovering: boolean;
  /** Turn it off and on without forgetting it (a door mid-swing, a spent button). */
  enabled: boolean;
  setText(text: string): void;
  remove(): void;
}

interface Target {
  object: THREE.Object3D;
  owner: string;
  options: InteractOptions;
  enabled: boolean;
  /** Which hands are inside it, so a touch counts once per reach. */
  touching: Set<'left' | 'right'>;
  bounds: THREE.Box3;
  boundsAge: number;
}

const DEFAULT_RANGE = 4;
const TOUCH_SLACK = 0.05;
const BOUNDS_REFRESH = 0.25;

export class Interactions {
  onError: (owner: string, err: unknown) => void = () => {};
  /** True in a frame where E (or B) was spent on operating something, so it is not also a pick-up. */
  consumed = false;
  /** Whether the right hand may operate things with its trigger: false while it holds something that fires. */
  triggerFree: () => boolean = () => true;

  private targets: Target[] = [];
  private hovered: Target | null = null;
  private pressed = false;
  private triggerPressed = false;
  private raycaster = new THREE.Raycaster();
  private hint: HTMLElement;

  constructor(
    private player: Player,
    private input: Input,
    private physics: Physics,
    uiRoot: HTMLElement,
  ) {
    this.hint = document.createElement('div');
    this.hint.className = 'interact-hint';
    this.hint.hidden = true;
    uiRoot.append(this.hint);
    // B on a controller reports as the E key, so one listener serves both.
    input.on('keydown', 'KeyE', () => (this.pressed = true), '~interact');
    input.on('mousedown', null, (button: number) => (this.triggerPressed ||= button === 0), '~interact');
  }

  /** Whether the player is pointing at something they can operate (the VR beam changes colour for it). */
  get hovering() {
    return this.hovered !== null;
  }

  add(object: THREE.Object3D, options: InteractOptions, owner: string): InteractHandle {
    if (!object || !(object as THREE.Object3D).isObject3D) throw new Error('ctx.interact: expected a THREE.Object3D');
    if (typeof options !== 'object' || options === null) throw new Error('ctx.interact: expected an options object');
    for (const key of ['onSelect', 'onHover'] as const) {
      if (options[key] !== undefined && typeof options[key] !== 'function') throw new Error(`ctx.interact: ${key} must be a function`);
    }
    const target: Target = {
      object,
      owner,
      options: { ...options },
      enabled: true,
      touching: new Set(),
      bounds: new THREE.Box3(),
      boundsAge: Infinity,
    };
    this.targets.push(target);
    const interactions = this;
    return {
      get hovering() {
        return interactions.hovered === target;
      },
      get enabled() {
        return target.enabled;
      },
      set enabled(value: boolean) {
        target.enabled = Boolean(value);
      },
      setText(text: string) {
        target.options.text = String(text);
      },
      remove() {
        interactions.forget(target);
      },
    };
  }

  removeOwned(owner: string) {
    for (const target of this.targets.filter((t) => t.owner === owner)) this.forget(target);
  }

  private forget(target: Target) {
    this.targets = this.targets.filter((t) => t !== target);
    if (this.hovered === target) this.hovered = null;
  }

  update(dt: number) {
    const { player, input } = this;
    const pressed = this.pressed;
    const trigger = this.triggerPressed;
    this.pressed = this.triggerPressed = false;
    this.consumed = false;

    // What the player is pointing at: the nearest target on the ray that
    // nothing solid stands in front of.
    const origin = player.aim ? player.aim.origin : player.getHead();
    const direction = player.aim ? player.aim.direction : player.getHeadForward();
    let found: Target | null = null;
    let nearest = Infinity;
    if (input.isActive) {
      this.raycaster.ray.set(origin, direction);
      const wall = this.physics.raycast(origin, direction, 30);
      for (const target of this.targets) {
        if (!target.enabled || !isShown(target.object)) continue;
        const range = target.options.range ?? DEFAULT_RANGE;
        this.raycaster.far = Math.min(range, nearest);
        let hit: THREE.Intersection | undefined;
        try {
          hit = this.raycaster.intersectObject(target.object, true)[0];
        } catch {
          continue; // unusual geometry must not break everything else
        }
        if (!hit) continue;
        // Something solid in the way, unless that something is the target itself.
        const blocked = wall && wall.distance < hit.distance - 0.05 && !(wall.object && isWithin(wall.object, target.object));
        if (blocked) continue;
        found = target;
        nearest = hit.distance;
      }
    }

    if (found !== this.hovered) {
      const before = this.hovered;
      this.hovered = found;
      if (before?.options.onHover) this.call(before, () => before.options.onHover?.(false));
      if (found?.options.onHover) this.call(found, () => found.options.onHover?.(true));
    }
    const text = found ? `${input.label('interact')}  ·  ${found.options.text ?? 'Use'}` : '';
    if (this.hint.textContent !== text) this.hint.textContent = text;
    if (this.hint.hidden !== !found) this.hint.hidden = !found;

    if (found && (pressed || (trigger && player.vr && this.triggerFree()))) {
      this.consumed = pressed;
      this.select(found, null);
    }

    // Touching, in VR: a hand going into the object operates it, once per reach.
    if (player.vr) {
      for (const target of this.targets) {
        if (!target.enabled || target.options.touch === false || !isShown(target.object)) {
          target.touching.clear();
          continue;
        }
        target.boundsAge += dt;
        if (target.boundsAge > BOUNDS_REFRESH) {
          target.bounds.setFromObject(target.object).expandByScalar(TOUCH_SLACK);
          target.boundsAge = 0;
        }
        for (const name of ['left', 'right'] as const) {
          const inside = target.bounds.containsPoint(player.hands[name].position);
          if (inside && !target.touching.has(name)) {
            target.touching.add(name);
            player.haptic(name, 0.4, 30);
            this.select(target, name);
          } else if (!inside) {
            target.touching.delete(name);
          }
        }
      }
    }
  }

  private select(target: Target, hand: 'left' | 'right' | null) {
    if (target.options.onSelect) this.call(target, () => target.options.onSelect?.(hand));
  }

  private call(target: Target, fn: () => void) {
    try {
      fn();
    } catch (err) {
      this.onError(target.owner, err);
    }
  }
}

function isShown(object: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = object; o; o = o.parent) if (!o.visible) return false;
  return true;
}

/** Whether `object` is `root` or somewhere inside it, or the other way round. */
function isWithin(object: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = object; o; o = o.parent) if (o === root) return true;
  for (let o: THREE.Object3D | null = root; o; o = o.parent) if (o === object) return true;
  return false;
}
