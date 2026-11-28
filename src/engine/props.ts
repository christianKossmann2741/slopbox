import * as THREE from 'three';
import type { Input } from './input';
import type { BodyOptions, Physics } from './physics';
import type { Player } from './player';

/**
 * Things the player holds: tools and weapons that sit in a hand, and loose
 * objects that can be picked up, carried and thrown.
 *
 * Modules say what an object is (`hold` it, or make it `grabbable`); this
 * takes care of everything that should feel the same for every prop: keeping
 * it in the hand, which button uses it, switching between the things carried,
 * picking up and letting go, and the throw.
 *
 * The same props work on a screen and in VR. In VR a hand is a controller. On
 * a screen there are no hands, so they are imagined at the lower corners of
 * the view, the way a first-person game shows what you carry.
 *
 * Conventions for a held object: its origin is where the hand grips it, -Z
 * points forward (down the barrel), +Y is up.
 */

export type HandName = 'left' | 'right';

export interface HoldOptions {
  /** Shown when the player switches to it. */
  name?: string;
  hand?: HandName;
  /** The hand's "use" button went down (right trigger in VR, left mouse button on a screen). */
  onUse?: () => void;
  onUseEnd?: () => void;
  /** It came into, or left, the hand (the player switched what they carry). */
  onEquip?: () => void;
  onUnequip?: () => void;
}

export interface GrabOptions {
  name?: string;
  /**
   * "use": squeeze once to take it and once more to put it down, for things
   * that are operated (the default when there is an onUse). "throw": held
   * only while the grip is squeezed, and thrown on letting go.
   */
  kind?: 'use' | 'throw';
  onUse?: () => void;
  onUseEnd?: () => void;
  onGrab?: (hand: HandName) => void;
  onRelease?: (hand: HandName) => void;
  /** How it behaves when loose. Defaults to a dynamic body; false leaves it where it is let go. */
  physics?: BodyOptions | false;
}

/** What the module gets back: a way to ask about the prop and to control it. */
export interface PropHandle {
  /** Which hand it is in right now, or null. */
  readonly hand: HandName | null;
  /** Where it points from and along: its "muzzle" child if it has one, else its own origin, along its -Z. */
  aim(): { origin: THREE.Vector3; direction: THREE.Vector3 };
  /** Bring it into the hand (a held prop), or drop it (a grabbed one). */
  equip(): void;
  release(): void;
  /** Forget it altogether. */
  remove(): void;
}

interface HandState {
  /** Buttons, as the VR session or the mouse and keyboard report them. */
  use: boolean;
  grip: boolean;
  wasUse: boolean;
  wasGrip: boolean;
  /** Recent positions, to know how fast the hand moves when something is thrown. */
  trail: { position: THREE.Vector3; dt: number }[];
  /** Props kept for this hand, and which one is out (-1 for none). */
  kept: Prop[];
  active: number;
  /** A loose object currently carried. It takes the place of whatever was out. */
  carried: Prop | null;
  /** The use button is down on this prop, so it must also be told when it ends. */
  using: Prop | null;
}

interface Prop {
  object: THREE.Object3D;
  owner: string;
  name: string;
  loose: boolean;
  kind: 'use' | 'throw';
  options: HoldOptions & GrabOptions;
  hand: HandName | null;
  /** Where the object sat relative to the hand when a throwable was taken. */
  offset: THREE.Matrix4 | null;
  body: ReturnType<Physics['bodyOf']>;
  radius: number;
}

const REACH = 0.14;
const POINT_RANGE = 4;
const POINT_SLACK = 0.12;
const SCREEN_REACH = 3;
const SCREEN_THROW_SPEED = 9;
/** Where the imagined hands sit on a screen, relative to the eyes. */
const SCREEN_HAND = new THREE.Vector3(0.24, -0.22, -0.48);

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const ONE = new THREE.Vector3(1, 1, 1);

export class Props {
  /** Told about failures in a module's callbacks, so the module's author hears of them. */
  onError: (owner: string, err: unknown) => void = () => {};
  /** A brief message for the player, e.g. the name of what they switched to. */
  announce: (text: string) => void = () => {};
  /** A buzz in a hand. Set by the VR session; nothing on a screen. */
  haptic: (hand: HandName, strength: number, milliseconds: number) => void = () => {};

  private hands: Record<HandName, HandState> = { left: newHand(), right: newHand() };
  private props: Prop[] = [];
  /** Key presses since the last frame, on a screen. Taken from key events so a quick tap is never missed. */
  private cyclePressed = false;
  private grabPressed = false;

  constructor(
    private player: Player,
    private input: Input,
    private physics: Physics,
    private camera: THREE.PerspectiveCamera,
  ) {
    // In VR these arrive from the controllers instead (the B button also reports as the E key there).
    input.on('keydown', 'KeyX', () => (this.cyclePressed = !player.vr), '~props');
    input.on('keydown', 'KeyE', () => (this.grabPressed = !player.vr), '~props');
  }

  // --- What modules call -------------------------------------------------------

  hold(object: THREE.Object3D, options: HoldOptions, owner: string): PropHandle {
    const prop = this.register(object, options, owner, false);
    const hand = options.hand === 'left' ? 'left' : 'right';
    const state = this.hands[hand];
    state.kept.push(prop);
    this.setActive(hand, state.kept.length - 1);
    return this.handle(prop);
  }

  grabbable(object: THREE.Object3D, options: GrabOptions, owner: string): PropHandle {
    const prop = this.register(object, options, owner, true);
    prop.kind = options.kind === 'use' || options.kind === 'throw' ? options.kind : options.onUse ? 'use' : 'throw';
    prop.body = this.physics.bodyOf(object);
    if (!prop.body && options.physics !== false) {
      prop.body = this.physics.add(object, { type: 'dynamic', ...(options.physics || {}) }, owner);
    }
    // A hand reaching for it should close around it, not bat it away.
    if (prop.body) this.physics.ignoreHands(prop.body);
    return this.handle(prop);
  }

  removeOwned(owner: string) {
    for (const prop of this.props.filter((p) => p.owner === owner)) this.remove(prop, false);
  }

  /** What is in each hand, for the world state the AI is given. */
  describe(): string[] {
    const out: string[] = [];
    for (const name of ['right', 'left'] as const) {
      const state = this.hands[name];
      const prop = state.carried ?? state.kept[state.active];
      const spare = state.kept.filter((p) => p !== prop).map((p) => `"${p.name}"`);
      if (!prop && spare.length === 0) continue;
      out.push(
        `${name} hand: ${prop ? `"${prop.name}" (module "${prop.owner}")` : 'empty'}` +
          (spare.length > 0 ? `; also carried: ${spare.join(', ')}` : ''),
      );
    }
    return out;
  }

  /** Whether this hand holds something with a use of its own, which then owns the hand's trigger. */
  usable(hand: HandName): boolean {
    const state = this.hands[hand];
    return Boolean((state.carried ?? state.kept[state.active])?.options.onUse);
  }

  /** The pick-up key went to something else this frame (operating a door, say). */
  cancelGrab() {
    this.grabPressed = false;
  }

  /** Whether this hand has something in it (the VR session hides its own marker for the hand then). */
  holding(hand: HandName): boolean {
    const state = this.hands[hand];
    return state.carried !== null || state.active >= 0;
  }

  // --- What the VR session calls -------------------------------------------------

  /** The state of a hand's buttons this frame. */
  setButtons(hand: HandName, use: boolean, grip: boolean) {
    this.hands[hand].use = use;
    this.hands[hand].grip = grip;
  }

  /** Switch the right hand to the next thing carried: each prop in turn, then the empty hand. */
  cycle() {
    const state = this.hands.right;
    if (state.kept.length === 0) return;
    const next = state.active + 1 >= state.kept.length ? -1 : state.active + 1;
    this.setActive('right', next);
    this.announce(next < 0 ? 'Empty hand' : state.kept[next].name);
    this.haptic('right', 0.3, 30);
  }

  // --- Each frame ------------------------------------------------------------------

  update(dt: number) {
    const { player, input } = this;

    if (!player.vr) {
      // On a screen the hands are imagined beside the view, and the mouse and
      // keyboard stand in for the controller buttons.
      this.camera.updateMatrixWorld(true);
      for (const name of ['left', 'right'] as const) {
        const hand = player.hands[name];
        _p.copy(SCREEN_HAND);
        if (name === 'left') _p.x = -_p.x;
        hand.position.copy(_p.applyMatrix4(this.camera.matrixWorld));
        hand.quaternion.setFromRotationMatrix(this.camera.matrixWorld);
      }
      const active = input.isActive;
      this.hands.right.use = active && input.isMouseDown(0);
      this.hands.left.use = false;
      if (this.cyclePressed) this.cycle();
      // E takes what is looked at and puts down what is carried; a click throws a throwable.
      const right = this.hands.right;
      if (this.grabPressed) {
        if (right.carried) this.drop('right', false);
        else {
          const prop = this.nearest('right');
          if (prop) this.take(prop, 'right');
        }
      } else if (right.carried?.kind === 'throw' && right.use && !right.wasUse) {
        this.drop('right', true);
        // That click was the throw; it must not also fire whatever comes back into the hand.
        right.wasUse = true;
      }
      right.grip = right.wasGrip = false;
    }
    this.cyclePressed = this.grabPressed = false;

    for (const name of ['left', 'right'] as const) {
      const state = this.hands[name];
      const hand = player.hands[name];
      state.trail.push({ position: hand.position.clone(), dt });
      if (state.trail.length > 6) state.trail.shift();

      if (state.grip && !state.wasGrip) this.gripDown(name);
      if (!state.grip && state.wasGrip && state.carried?.kind === 'throw') this.drop(name, true);
      state.wasGrip = state.grip;

      const prop = state.carried ?? state.kept[state.active] ?? null;
      if (state.use && !state.wasUse && prop?.options.onUse) {
        state.using = prop;
        this.call(prop, prop.options.onUse);
      }
      if (state.using && (!state.use || state.using !== prop)) {
        const ended = state.using;
        state.using = null;
        if (ended.options.onUseEnd) this.call(ended, ended.options.onUseEnd);
      }
      state.wasUse = state.use;

      if (prop) this.place(prop, hand);
    }
  }

  private gripDown(name: HandName) {
    const state = this.hands[name];
    if (state.carried) {
      if (state.carried.kind === 'use') this.drop(name, false);
      return;
    }
    const prop = this.nearest(name);
    if (prop) this.take(prop, name);
  }

  /** The loose prop this hand can take: one it touches, else one it points at. */
  private nearest(name: HandName): Prop | null {
    const hand = this.player.hands[name];
    const screen = !this.player.vr;
    const origin = screen ? this.player.getHead() : hand.position;
    const direction = screen ? this.player.getHeadForward() : new THREE.Vector3(0, 0, -1).applyQuaternion(hand.quaternion);
    let best: Prop | null = null;
    let bestScore = Infinity;
    for (const prop of this.props) {
      if (!prop.loose || prop.hand || !isShown(prop.object)) continue;
      const centre = prop.object.getWorldPosition(_p);
      const distance = centre.distanceTo(hand.position) - prop.radius;
      if (!screen && distance < REACH) {
        if (distance < bestScore) {
          best = prop;
          bestScore = distance;
        }
        continue;
      }
      // Pointed at: how far along the ray it is, and how far off to the side.
      const along = centre.clone().sub(origin).dot(direction);
      if (along < 0 || along > (screen ? SCREEN_REACH : POINT_RANGE)) continue;
      const off = centre.clone().sub(origin).addScaledVector(direction, -along).length();
      if (off > prop.radius + POINT_SLACK) continue;
      const score = 10 + along + off;
      if (score < bestScore) {
        best = prop;
        bestScore = score;
      }
    }
    return best;
  }

  private take(prop: Prop, name: HandName) {
    const state = this.hands[name];
    const hand = this.player.hands[name];
    prop.hand = name;
    state.carried = prop;
    // What was out steps aside while something is carried.
    const kept = state.kept[state.active];
    if (kept) kept.object.visible = false;
    if (prop.body) this.physics.setCarried(prop.body, true);

    // Something operated snaps into the grip; something thrown stays as it was
    // taken if the hand actually reached it, and comes to the palm otherwise.
    prop.offset = null;
    if (prop.kind === 'throw' && prop.object.getWorldPosition(_p).distanceTo(hand.position) < prop.radius + REACH) {
      prop.object.updateWorldMatrix(true, false);
      prop.offset = _m.compose(hand.position, hand.quaternion, ONE).invert().multiply(prop.object.matrixWorld).clone();
    }
    this.haptic(name, 0.5, 40);
    if (prop.options.onGrab) this.call(prop, () => prop.options.onGrab?.(name));
  }

  private drop(name: HandName, thrown: boolean) {
    const state = this.hands[name];
    const prop = state.carried;
    if (!prop) return;
    state.carried = null;
    prop.hand = null;
    prop.offset = null;
    const kept = state.kept[state.active];
    if (kept) kept.object.visible = true;

    const velocity = new THREE.Vector3();
    if (thrown) {
      if (this.player.vr) {
        // The hand's speed over the last few frames, which is steadier than the last one alone.
        const trail = state.trail;
        const time = trail.slice(1).reduce((sum, t) => sum + t.dt, 0);
        if (trail.length > 1 && time > 0) velocity.copy(trail[trail.length - 1].position).sub(trail[0].position).divideScalar(time);
      } else {
        velocity.copy(this.player.getHeadForward()).multiplyScalar(SCREEN_THROW_SPEED);
      }
      velocity.add(this.player.velocity);
    }
    if (prop.body) this.physics.setCarried(prop.body, false, velocity);
    this.haptic(name, 0.3, 30);
    if (prop.options.onRelease) this.call(prop, () => prop.options.onRelease?.(name));
  }

  /** Put a prop where the hand is. */
  private place(prop: Prop, hand: THREE.Object3D) {
    const { object } = prop;
    _m.compose(hand.position, hand.quaternion, ONE);
    if (prop.offset) _m.multiply(prop.offset);
    const parent = object.parent;
    if (parent) {
      parent.updateWorldMatrix(true, false);
      _m.premultiply(new THREE.Matrix4().copy(parent.matrixWorld).invert());
    }
    // Its own scale is the module's business and is left alone.
    _m.decompose(object.position, object.quaternion, _s);
  }

  private setActive(name: HandName, index: number) {
    const state = this.hands[name];
    const before = state.kept[state.active];
    const after = state.kept[index];
    state.active = index;
    for (const prop of state.kept) {
      prop.hand = prop === after ? name : null;
      prop.object.visible = prop === after && !state.carried;
    }
    if (before && before !== after && before.options.onUnequip) this.call(before, before.options.onUnequip);
    if (after && after !== before && after.options.onEquip) this.call(after, after.options.onEquip);
  }

  // --- Bookkeeping -------------------------------------------------------------------

  private register(object: THREE.Object3D, options: HoldOptions & GrabOptions, owner: string, loose: boolean): Prop {
    if (!object || !(object as THREE.Object3D).isObject3D) throw new Error('expected a THREE.Object3D to hold');
    if (typeof options !== 'object' || options === null) throw new Error('expected an options object');
    for (const key of ['onUse', 'onUseEnd', 'onEquip', 'onUnequip', 'onGrab', 'onRelease'] as const) {
      const value = (options as Record<string, unknown>)[key];
      if (value !== undefined && typeof value !== 'function') throw new Error(`${key} must be a function`);
    }
    if (this.props.some((p) => p.object === object)) throw new Error('this object is already a prop');
    const sphere = new THREE.Box3().setFromObject(object).getBoundingSphere(new THREE.Sphere());
    const prop: Prop = {
      object,
      owner,
      name: typeof options.name === 'string' && options.name ? options.name : object.name || 'item',
      loose,
      kind: 'use',
      options,
      hand: null,
      offset: null,
      body: null,
      radius: Number.isFinite(sphere.radius) ? Math.min(sphere.radius, 1.5) : 0.1,
    };
    this.props.push(prop);
    return prop;
  }

  private remove(prop: Prop, callbacks: boolean) {
    for (const name of ['left', 'right'] as const) {
      const state = this.hands[name];
      if (state.using === prop) state.using = null;
      if (state.carried === prop) {
        state.carried = null;
        const kept = state.kept[state.active];
        if (kept) kept.object.visible = true;
      }
      const index = state.kept.indexOf(prop);
      if (index >= 0) {
        const wasActive = index === state.active;
        state.kept.splice(index, 1);
        if (wasActive) {
          if (callbacks && prop.options.onUnequip) this.call(prop, prop.options.onUnequip);
          // Fall back to whatever else is carried.
          state.active = -1;
          if (state.kept.length > 0) this.setActive(name, Math.min(index, state.kept.length - 1));
        } else if (index < state.active) {
          state.active--;
        }
      }
    }
    prop.hand = null;
    this.props = this.props.filter((p) => p !== prop);
  }

  private handle(prop: Prop): PropHandle {
    const props = this;
    return {
      get hand() {
        return prop.hand;
      },
      aim() {
        const source = prop.object.getObjectByName('muzzle') ?? prop.object;
        source.updateWorldMatrix(true, false);
        const origin = source.getWorldPosition(new THREE.Vector3());
        const direction = new THREE.Vector3(0, 0, -1).applyQuaternion(prop.object.getWorldQuaternion(_q)).normalize();
        // On a screen the prop sits off to the side, so its own direction
        // would miss the crosshair: aim at what the crosshair is on instead.
        if (!props.player.vr && prop.hand) {
          const eye = props.player.getHead();
          const forward = props.player.getHeadForward();
          const hit = props.physics.raycast(eye, forward, 200);
          const target = eye.clone().addScaledVector(forward, hit ? Math.max(hit.distance, 2) : 60);
          direction.copy(target).sub(origin).normalize();
        }
        return { origin, direction };
      },
      equip() {
        for (const name of ['left', 'right'] as const) {
          const index = props.hands[name].kept.indexOf(prop);
          if (index >= 0) props.setActive(name, index);
        }
      },
      release() {
        for (const name of ['left', 'right'] as const) {
          const state = props.hands[name];
          if (state.carried === prop) props.drop(name, false);
          else if (state.kept[state.active] === prop) props.setActive(name, -1);
        }
      },
      remove() {
        props.remove(prop, true);
      },
    };
  }

  private call(prop: Prop, fn: () => void) {
    try {
      fn();
    } catch (err) {
      this.onError(prop.owner, err);
    }
  }
}

function newHand(): HandState {
  return { use: false, grip: false, wasUse: false, wasGrip: false, trail: [], kept: [], active: -1, carried: null, using: null };
}

function isShown(object: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = object; o; o = o.parent) if (!o.visible) return false;
  return true;
}
