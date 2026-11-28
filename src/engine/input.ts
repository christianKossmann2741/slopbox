export type InputEventType = 'keydown' | 'keyup' | 'mousedown' | 'mouseup' | 'wheel';

interface Listener {
  type: InputEventType;
  /** KeyboardEvent.code to match, or null for every key. Unused for mouse events. */
  code: string | null;
  fn: (value: any, event: Event) => void;
  owner: string;
}

/** What each control is called on a controller, for telling a VR player what to press. */
const VR_NAMES: Record<string, string> = {
  Mouse0: 'right trigger',
  Mouse2: 'right grip',
  Wheel: 'right stick up or down',
  Space: 'A',
  KeyE: 'B',
  KeyR: 'Y',
  KeyQ: 'left grip',
  KeyG: 'right stick click',
  KeyX: 'X',
  ShiftLeft: 'left stick click',
  move: 'left stick',
  turn: 'right stick',
  use: 'right trigger',
  interact: 'B',
  grab: 'grip',
  switch: 'X',
};
const SCREEN_NAMES: Record<string, string> = {
  Mouse0: 'left click',
  Mouse2: 'right click',
  Wheel: 'mouse wheel',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  move: 'W A S D',
  turn: 'arrow keys',
  use: 'left click',
  interact: 'E',
  grab: 'E',
  switch: 'X',
};

/** Keys the game keeps for itself; modules never see them. */
const RESERVED = new Set(['KeyT', 'Escape', 'Enter']);

/**
 * Keyboard and mouse state for gameplay. Everything here is live only while
 * the player is "in control" (pointer locked, chat closed), so typing a chat
 * message never walks the player around or fires a module's key binding.
 */
export class Input {
  /** Raw mouse movement since the last frame, consumed by the player controller. */
  mouseDX = 0;
  mouseDY = 0;
  onListenerError: (owner: string, err: unknown) => void = () => {};

  /** Whether the player is on VR controllers rather than a keyboard and mouse. Set by the VR session. */
  vr = false;
  /** Stick positions and how far triggers are squeezed, from the VR session; all zero on a screen. */
  private sticks = { moveX: 0, moveY: 0, turnX: 0, turnY: 0 };
  private squeezes = { rightTrigger: 0, rightGrip: 0, leftGrip: 0 };

  private keys = new Set<string>();
  private buttons = new Set<number>();
  private listeners: Listener[] = [];
  private active = false;

  constructor(private canvas: HTMLCanvasElement) {
    window.addEventListener('keydown', (e) => {
      if (!this.active || RESERVED.has(e.code)) return;
      // Stop the browser from scrolling or triggering shortcuts mid-game.
      if (!e.metaKey && !e.ctrlKey) e.preventDefault();
      if (e.repeat) return;
      this.keys.add(e.code);
      this.dispatch('keydown', e.code, e.code, e);
    });
    window.addEventListener('keyup', (e) => {
      if (!this.keys.delete(e.code)) return;
      if (this.active) this.dispatch('keyup', e.code, e.code, e);
    });
    window.addEventListener('mousemove', (e) => {
      if (!this.active) return;
      this.mouseDX += e.movementX;
      this.mouseDY += e.movementY;
    });
    window.addEventListener('mousedown', (e) => {
      if (!this.active) return;
      this.buttons.add(e.button);
      this.dispatch('mousedown', null, e.button, e);
    });
    window.addEventListener('mouseup', (e) => {
      if (!this.buttons.delete(e.button)) return;
      if (this.active) this.dispatch('mouseup', null, e.button, e);
    });
    window.addEventListener(
      'wheel',
      (e) => {
        if (this.active) this.dispatch('wheel', null, e.deltaY, e);
      },
      { passive: true },
    );
    window.addEventListener('blur', () => this.release());
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  /** Whether the player currently controls the game (set from pointer-lock state). */
  get isActive() {
    return this.active;
  }

  setActive(active: boolean) {
    this.active = active;
    if (!active) this.release();
  }

  isDown(code: string) {
    return this.keys.has(code);
  }

  isMouseDown(button = 0) {
    return this.buttons.has(button);
  }

  // --- Controls that mean the same on a screen and in VR --------------------------

  /**
   * Where the player is steering: x is right (+) or left (-), y is forward (+)
   * or back (-), each from -1 to 1. W A S D on a screen, the left stick in VR.
   */
  get move(): { x: number; y: number } {
    if (!this.active) return { x: 0, y: 0 };
    const x = Number(this.keys.has('KeyD')) - Number(this.keys.has('KeyA'));
    const y = Number(this.keys.has('KeyW')) - Number(this.keys.has('KeyS'));
    return this.vr ? { x: this.sticks.moveX, y: this.sticks.moveY } : { x, y };
  }

  /** A second pair of axes: the arrow keys on a screen, the right stick in VR. x is right, y is up. */
  get turn(): { x: number; y: number } {
    if (!this.active) return { x: 0, y: 0 };
    const x = Number(this.keys.has('ArrowRight')) - Number(this.keys.has('ArrowLeft'));
    const y = Number(this.keys.has('ArrowUp')) - Number(this.keys.has('ArrowDown'));
    return this.vr ? { x: this.sticks.turnX, y: this.sticks.turnY } : { x, y };
  }

  /** How far each squeezable control is pressed, 0 to 1. On a screen the mouse buttons and Q stand in, as 0 or 1. */
  get analog(): { rightTrigger: number; rightGrip: number; leftGrip: number } {
    if (!this.active) return { rightTrigger: 0, rightGrip: 0, leftGrip: 0 };
    if (this.vr) return { ...this.squeezes };
    return { rightTrigger: Number(this.buttons.has(0)), rightGrip: Number(this.buttons.has(2)), leftGrip: Number(this.keys.has('KeyQ')) };
  }

  /**
   * What to call a control when telling the player to press it, for how they
   * are playing right now: label("KeyE") is "E" on a screen and "B" in VR.
   * Takes key codes, "Mouse0", "Mouse2", "Wheel", and the roles "move",
   * "turn", "use", "interact", "grab" and "switch".
   */
  label(code: string): string {
    const name = String(code);
    const screen = SCREEN_NAMES[name] ?? name.replace(/^Key|^Digit/, '');
    return this.vr ? (VR_NAMES[name] ?? screen) : screen;
  }

  setSticks(moveX: number, moveY: number, turnX: number, turnY: number) {
    this.sticks = { moveX, moveY, turnX, turnY };
  }

  setSqueezes(rightTrigger: number, rightGrip: number, leftGrip: number) {
    this.squeezes = { rightTrigger, rightGrip, leftGrip };
  }

  // --- Input that does not come from a keyboard or mouse ---------------------
  // VR controllers are presented to the game as the keys and buttons it already
  // understands, so everything written for a keyboard keeps working.

  /** Hold or release a key by code, as if it were on a keyboard. */
  setKey(code: string, down: boolean) {
    if (!this.active || RESERVED.has(code) || this.keys.has(code) === down) return;
    if (down) this.keys.add(code);
    else this.keys.delete(code);
    this.dispatch(down ? 'keydown' : 'keyup', code, code, new Event(down ? 'keydown' : 'keyup'));
  }

  /** Hold or release a mouse button by number (0 is the left button). */
  setButton(button: number, down: boolean) {
    if (!this.active || this.buttons.has(button) === down) return;
    if (down) this.buttons.add(button);
    else this.buttons.delete(button);
    this.dispatch(down ? 'mousedown' : 'mouseup', null, button, new Event(down ? 'mousedown' : 'mouseup'));
  }

  /** One notch of the mouse wheel; positive is down, as in a wheel event's deltaY. */
  scroll(deltaY: number) {
    if (this.active) this.dispatch('wheel', null, deltaY, new Event('wheel'));
  }

  on(type: InputEventType, code: string | null, fn: Listener['fn'], owner: string) {
    if (typeof fn !== 'function') throw new Error(`input: handler for ${type} must be a function`);
    this.listeners.push({ type, code, fn, owner });
  }

  removeOwned(owner: string) {
    this.listeners = this.listeners.filter((l) => l.owner !== owner);
  }

  private release() {
    this.keys.clear();
    this.buttons.clear();
    this.mouseDX = 0;
    this.mouseDY = 0;
  }

  private dispatch(type: InputEventType, code: string | null, value: unknown, event: Event) {
    for (const listener of [...this.listeners]) {
      if (listener.type !== type) continue;
      if (listener.code !== null && code !== null && listener.code !== code) continue;
      try {
        listener.fn(value, event);
      } catch (err) {
        this.onListenerError(listener.owner, err);
      }
    }
  }
}
