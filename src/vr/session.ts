import * as THREE from 'three';
import type { Settings } from '../api';
import type { Engine } from '../engine/engine';
import { DEFAULT_EYE_HEIGHT, type VrDrive } from '../engine/player';
import { VrPanels } from './panels';
import { Voice } from './voice';

/**
 * Playing in a VR headset.
 *
 * The world, the player's body and everything modules do stay exactly as they
 * are on a screen. What changes is where movement, aim and the view come from:
 *
 * - the headset places the camera, and steps taken in the room move the body;
 * - the left stick walks, the right stick turns;
 * - the right hand's pointing ray is what the player aims with;
 * - the other controller buttons arrive as the keys and mouse buttons that
 *   modules already listen for;
 * - the left trigger is held to talk to the AI.
 *
 * The headset reports poses in "room space". Rather than parent the camera to
 * a moving rig, the room itself is shifted and turned each frame (an offset
 * reference space), so that every pose three.js hands out (camera, hands) is
 * already in world coordinates, the way all existing code expects.
 */

export interface VrHost {
  settings(): Settings;
  /** Something the player said, already turned into text. */
  onSpeech(text: string): void;
  /** The session started or ended. */
  onChange(inVr: boolean): void;
  chatLog: HTMLElement;
  moduleUi: HTMLElement;
}

/** How the buttons of each controller reach the game. Indexes follow the WebXR "xr-standard" layout. */
const BUTTONS = { trigger: 0, grip: 1, stick: 3, lower: 4, upper: 5 } as const;
const RIGHT_KEYS: [number, string][] = [
  [BUTTONS.stick, 'KeyG'],
  [BUTTONS.lower, 'Space'], // A
  [BUTTONS.upper, 'KeyE'], // B
];
const LEFT_KEYS: [number, string][] = [
  [BUTTONS.grip, 'KeyQ'],
  [BUTTONS.stick, 'ShiftLeft'],
  [BUTTONS.upper, 'KeyR'], // Y
];
const DEADZONE = 0.15;
const TARGET_FRAME_RATE = 72;
const LASER_LENGTH = 12;
const MICROPHONE_WAIT_MS = 20000;

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);

/** Stick travel with the slack around the centre removed. */
function stick(value: number | undefined): number {
  const v = value ?? 0;
  return Math.abs(v) < DEADZONE ? 0 : (v - Math.sign(v) * DEADZONE) / (1 - DEADZONE);
}

function pressed(gamepad: Gamepad, index: number): boolean {
  const button = gamepad.buttons[index];
  return Boolean(button) && (button.pressed || button.value > 0.5);
}

interface Hand {
  /** Where the controller points from (the "target ray"). */
  ray: THREE.Object3D;
  /** Where the controller is held (the "grip"). */
  grip: THREE.Object3D;
  /** The small marker drawn where the hand is. */
  block: THREE.Object3D | null;
  source: XRInputSource | null;
}

export class VrSession {
  /** The browser has a headset to offer. */
  supported = false;
  presenting = false;

  private session: XRSession | null = null;
  private baseSpace: XRReferenceSpace | null = null;
  private hands: Hand[] = [];
  private visuals = new THREE.Group();
  private laser: THREE.Line;
  private dot: THREE.Mesh;
  private panels: VrPanels | null = null;
  private voice = new Voice();
  private talking = false;

  /** Where the room currently sits in the world: its origin and its turn about the vertical. */
  private roomPosition = new THREE.Vector3();
  private roomYaw = 0;
  /** The head's place within the room last frame, to tell how far the player really stepped. */
  private headInRoom = new THREE.Vector3();
  private headKnown = false;
  private drive: VrDrive = { forward: 0, strafe: 0, heading: 0, turn: 0, lift: 0, shiftX: 0, shiftZ: 0 };
  private wheelArmed = true;
  private cycleWasDown = false;
  private lights = new Map<THREE.Light, boolean>();
  private lightSweep = 0;
  private sunMapSize = 0;

  constructor(
    private engine: Engine,
    private host: VrHost,
  ) {
    const material = new THREE.LineBasicMaterial({ color: 0x35c8ff, transparent: true, opacity: 0.7, fog: false, toneMapped: false });
    this.laser = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)]),
      material,
    );
    this.laser.frustumCulled = false;
    this.dot = new THREE.Mesh(
      new THREE.SphereGeometry(0.012, 12, 8),
      new THREE.MeshBasicMaterial({ color: 0x35c8ff, fog: false, toneMapped: false }),
    );
    this.visuals.add(this.laser, this.dot);
    this.visuals.name = 'vr-hands';
  }

  /** Find out whether this browser can enter VR. */
  async detect(): Promise<boolean> {
    try {
      this.supported = Boolean(await navigator.xr?.isSessionSupported('immersive-vr'));
    } catch {
      this.supported = false;
    }
    return this.supported;
  }

  /** Enter VR. Must be called from a click. */
  async start(): Promise<void> {
    if (this.session || !navigator.xr) return;
    const { renderer, scene, player, input } = this.engine;
    const settings = this.host.settings();

    // The microphone prompt cannot be answered from inside VR, so ask first.
    // A microphone that never answers must not keep the player out of VR.
    await Promise.race([this.voice.prepare(), new Promise((resolve) => setTimeout(resolve, MICROPHONE_WAIT_MS))]);

    let session: XRSession;
    try {
      session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor'] });
    } catch (err) {
      // Answering the microphone prompt can use up the click that entering VR needs.
      if (err instanceof DOMException && err.name === 'SecurityError') throw new Error('press Enter VR once more.');
      throw err;
    }
    this.session = session;
    renderer.xr.enabled = true;
    renderer.xr.setReferenceSpace(null as unknown as XRReferenceSpace);
    renderer.xr.setReferenceSpaceType('local-floor');
    renderer.xr.setFramebufferScaleFactor(settings.vrRenderScale);
    await renderer.xr.setSession(session);
    this.baseSpace = renderer.xr.getReferenceSpace();
    // A standalone headset holds 72 frames a second far more easily than its default 90.
    void session.updateTargetFrameRate?.(TARGET_FRAME_RATE)?.catch(() => {});

    for (let i = 0; i < 2; i++) {
      const ray = renderer.xr.getController(i);
      const hand: Hand = { ray, grip: renderer.xr.getControllerGrip(i), block: null, source: null };
      ray.addEventListener('connected', (event) => (hand.source = event.data));
      ray.addEventListener('disconnected', () => (hand.source = null));
      scene.add(hand.ray, hand.grip);
      // Something to see where each hand is: a small dark block, like the tip of a controller.
      const block = new THREE.Mesh(
        new THREE.BoxGeometry(0.04, 0.035, 0.11),
        new THREE.MeshStandardMaterial({ color: 0x1c1d21, roughness: 0.5 }),
      );
      block.position.z = 0.02;
      hand.grip.add(block);
      hand.block = block;
      this.hands.push(hand);
    }
    scene.add(this.visuals, player.hands.left, player.hands.right);

    this.panels = new VrPanels(this.host.chatLog, this.host.moduleUi);
    scene.add(this.panels.view);
    if (!this.voice.ready) this.panels.setVoice(this.voice.problem, true);

    this.roomYaw = player.yaw;
    this.roomPosition.copy(player.position);
    this.headKnown = false;
    player.pitch = 0;
    player.vrDrive = () => this.drive;
    input.setActive(true);
    input.vr = true;
    this.engine.physics.setHandsSolid(true);
    this.engine.props.haptic = (name, strength, milliseconds) => {
      const gamepad = this.hands.find((hand) => hand.source?.handedness === name)?.source?.gamepad;
      const actuator = (gamepad as unknown as { hapticActuators?: { pulse?(value: number, duration: number): Promise<unknown> }[] })
        ?.hapticActuators?.[0];
      void actuator?.pulse?.(Math.min(1, Math.max(0, strength)), milliseconds)?.catch?.(() => {});
    };

    this.presenting = true;
    this.engine.onBeforeFrame = (dt, frame) => this.beforeFrame(dt, frame);
    this.engine.onAfterFrame = () => this.afterFrame();
    session.addEventListener('end', () => this.ended());
    this.host.onChange(true);
  }

  end() {
    void this.session?.end();
  }

  private ended() {
    const { renderer, scene, player, input } = this.engine;
    this.engine.onBeforeFrame = null;
    this.engine.onAfterFrame = null;
    if (this.talking) void this.voice.stop().catch(() => {});
    this.talking = false;
    this.voice.dispose();

    player.vrDrive = null;
    player.aim = null;
    input.vr = false;
    input.setSticks(0, 0, 0, 0);
    input.setSqueezes(0, 0, 0);
    this.engine.physics.setHandsSolid(false);
    this.engine.props.haptic = () => {};
    input.setActive(false);
    for (const hand of this.hands) {
      scene.remove(hand.ray, hand.grip);
      hand.grip.clear();
    }
    this.hands = [];
    scene.remove(this.visuals, player.hands.left, player.hands.right);
    this.panels?.dispose();
    this.panels = null;
    for (const [light, cast] of this.lights) light.castShadow = cast;
    this.lights.clear();
    if (this.sunMapSize) this.setSunMap(this.sunMapSize);
    this.sunMapSize = 0;

    renderer.xr.setReferenceSpace(null as unknown as XRReferenceSpace);
    renderer.xr.enabled = false;
    this.session = null;
    this.baseSpace = null;
    this.presenting = false;
    this.engine.restoreScreen();
    this.host.onChange(false);
  }

  // --- Each frame ------------------------------------------------------------

  /** Read the headset and the controllers, before the player and the world move. */
  private beforeFrame(dt: number, frame: XRFrame | undefined) {
    const { renderer, player, input, physics, props } = this.engine;
    const drive = this.drive;
    drive.forward = drive.strafe = drive.turn = drive.lift = drive.shiftX = drive.shiftZ = 0;
    const space = renderer.xr.getReferenceSpace();
    const pose = frame && space ? frame.getViewerPose(space) : null;
    if (!pose) return;

    // The pose is already in world coordinates, because the room was placed
    // there (see afterFrame). Undo that placement to learn where in the room
    // the head is, and so how far the player stepped since the last frame.
    const { position, orientation } = pose.transform;
    player.head.position.set(position.x, position.y, position.z);
    player.head.forward.set(0, 0, -1).applyQuaternion(_q.set(orientation.x, orientation.y, orientation.z, orientation.w));
    const inRoom = _v.copy(player.head.position).sub(this.roomPosition).applyAxisAngle(UP, -this.roomYaw);
    if (this.headKnown) {
      const step = inRoom.clone().sub(this.headInRoom).applyAxisAngle(UP, this.roomYaw);
      drive.shiftX = step.x;
      drive.shiftZ = step.z;
    }
    this.headInRoom.copy(inRoom);
    this.headKnown = true;
    drive.heading = Math.atan2(-player.head.forward.x, -player.head.forward.z);

    let rightRay: THREE.Object3D | null = null;
    const sticks = { moveX: 0, moveY: 0, turnX: 0, turnY: 0 };
    const squeezes = { rightTrigger: 0, rightGrip: 0, leftGrip: 0 };
    for (const hand of this.hands) {
      const source = hand.source;
      const gamepad = source?.gamepad;
      if (!source || !gamepad) continue;
      const right = source.handedness === 'right';
      const name = right ? 'right' : 'left';
      // A hand is where the controller is held, facing the way it points: what
      // is put in it then lines up with the beam, as a gun's barrel should.
      player.hands[name].position.copy(hand.grip.position);
      player.hands[name].quaternion.copy(hand.ray.quaternion);
      // The hand's own marker makes way for whatever it holds.
      if (hand.block) hand.block.visible = !props.holding(name);
      const x = stick(gamepad.axes[2]);
      const y = stick(gamepad.axes[3]);

      if (right) {
        rightRay = hand.ray;
        sticks.turnX = x;
        sticks.turnY = -y;
        squeezes.rightTrigger = gamepad.buttons[BUTTONS.trigger]?.value ?? 0;
        squeezes.rightGrip = gamepad.buttons[BUTTONS.grip]?.value ?? 0;
        drive.turn = -x * THREE.MathUtils.degToRad(this.host.settings().vrTurnSpeed) * dt;
        if (player.flying) {
          drive.lift = -y;
        } else if (Math.abs(y) > 0.7 && this.wheelArmed) {
          // A flick of the stick is one notch of the mouse wheel (weapon and tool switching).
          this.wheelArmed = false;
          input.scroll(Math.sign(y) * 100);
        } else if (Math.abs(y) < 0.3) {
          this.wheelArmed = true;
        }
        input.setButton(0, pressed(gamepad, BUTTONS.trigger));
        input.setButton(2, pressed(gamepad, BUTTONS.grip));
        for (const [button, code] of RIGHT_KEYS) input.setKey(code, pressed(gamepad, button));
        props.setButtons('right', pressed(gamepad, BUTTONS.trigger), pressed(gamepad, BUTTONS.grip));
      } else {
        drive.forward = -y;
        drive.strafe = x;
        sticks.moveX = x;
        sticks.moveY = -y;
        squeezes.leftGrip = gamepad.buttons[BUTTONS.grip]?.value ?? 0;
        // Anything written for W A S D (a car made on the desktop) is driven by the stick too.
        input.setKey('KeyW', y < -0.5);
        input.setKey('KeyS', y > 0.5);
        input.setKey('KeyA', x < -0.5);
        input.setKey('KeyD', x > 0.5);
        for (const [button, code] of LEFT_KEYS) input.setKey(code, pressed(gamepad, button));
        // The left trigger is for talking, so the left hand uses what it holds with Y.
        props.setButtons('left', pressed(gamepad, BUTTONS.upper), pressed(gamepad, BUTTONS.grip));
        // X switches between the things carried in the right hand.
        const cycle = pressed(gamepad, BUTTONS.lower);
        if (cycle && !this.cycleWasDown) props.cycle();
        this.cycleWasDown = cycle;
        this.talk(pressed(gamepad, BUTTONS.trigger));
        if (this.panels && this.panels.wrist.parent !== hand.grip) {
          // Above the back of the hand, leaning toward the face.
          this.panels.wrist.position.set(0, 0.11, -0.04);
          this.panels.wrist.rotation.set(-0.9, 0, 0);
          hand.grip.add(this.panels.wrist);
        }
      }
    }

    input.setSticks(sticks.moveX, sticks.moveY, sticks.turnX, sticks.turnY);
    input.setSqueezes(squeezes.rightTrigger, squeezes.rightGrip, squeezes.leftGrip);

    // Aim: the right hand's pointing ray, with a faint beam to show it.
    if (rightRay) {
      const origin = rightRay.getWorldPosition(new THREE.Vector3());
      const direction = new THREE.Vector3(0, 0, -1).applyQuaternion(rightRay.getWorldQuaternion(_q));
      player.aim = { origin, direction };
      const hit = physics.raycast(origin, direction, LASER_LENGTH);
      const floor = direction.y < -1e-3 && origin.y > 0 && this.engine.env.floorSolid ? origin.y / -direction.y : Infinity;
      const length = Math.min(hit?.distance ?? Infinity, floor, LASER_LENGTH);
      const end = origin.clone().addScaledVector(direction, length);
      const points = this.laser.geometry.attributes.position as THREE.BufferAttribute;
      points.setXYZ(0, origin.x, origin.y, origin.z);
      points.setXYZ(1, end.x, end.y, end.z);
      points.needsUpdate = true;
      this.dot.position.copy(end);
      this.dot.visible = length < LASER_LENGTH;
      // The beam turns green on something that can be operated.
      const colour = this.engine.interactions.hovering ? 0x4be38a : 0x35c8ff;
      (this.laser.material as THREE.LineBasicMaterial).color.setHex(colour);
      (this.dot.material as THREE.MeshBasicMaterial).color.setHex(colour);
      this.laser.visible = true;
    } else {
      player.aim = null;
      this.laser.visible = this.dot.visible = false;
    }

    this.panels?.update(dt);
    this.panels?.follow(dt, player.head.position, drive.heading);
    this.lightSweep -= dt;
    if (this.lightSweep <= 0) {
      this.lightSweep = 1;
      this.lightenLoad();
    }
  }

  /** After the player has moved: put the room where it keeps the head over the body. */
  private afterFrame() {
    const { renderer, player } = this.engine;
    if (!this.baseSpace) return;
    this.roomYaw = player.yaw;
    const offset = _v.set(this.headInRoom.x, 0, this.headInRoom.z).applyAxisAngle(UP, this.roomYaw);
    this.roomPosition.set(
      player.position.x - offset.x,
      // Modules change eye height (to sit down, say); the real floor moves by the same amount.
      player.position.y + (player.eyeHeight - DEFAULT_EYE_HEIGHT),
      player.position.z - offset.z,
    );
    // The reference space wants the opposite: where the world's origin is, seen from the room.
    const inverse = _v.copy(this.roomPosition).negate().applyAxisAngle(UP, -this.roomYaw);
    const half = -this.roomYaw / 2;
    renderer.xr.setReferenceSpace(
      this.baseSpace.getOffsetReferenceSpace(
        new XRRigidTransform({ x: inverse.x, y: inverse.y, z: inverse.z }, { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }),
      ),
    );
  }

  // --- Talking -----------------------------------------------------------------

  private talk(held: boolean) {
    if (held === this.talking) return;
    this.talking = held;
    const panels = this.panels;
    if (!this.voice.ready) {
      if (held) panels?.setVoice(this.voice.problem, true);
      return;
    }
    if (held) {
      this.voice.start();
      panels?.setVoice('● Listening…');
      return;
    }
    panels?.setVoice('Working out what you said…');
    this.voice.stop().then(
      (text) => {
        if (!text) {
          panels?.setVoice('I did not catch that. Hold the trigger while you speak.', true);
          return;
        }
        panels?.setVoice(`“${text}”`);
        this.host.onSpeech(text);
      },
      (err) => panels?.setVoice(err instanceof Error ? err.message : String(err), true),
    );
  }

  // --- Keeping a standalone headset fast enough ----------------------------------

  /**
   * Extra shadow-casting lights each redraw the scene several times per eye,
   * which a headset cannot afford. In VR only the sun casts shadows, and only
   * if the player left that on.
   */
  private lightenLoad() {
    const { scene, env } = this.engine;
    const sunShadows = this.host.settings().vrShadows;
    scene.traverse((object) => {
      const light = object as THREE.Light;
      if (!light.isLight || !('castShadow' in light)) return;
      const allowed = light === env.sun && sunShadows;
      if (light.castShadow && !allowed) {
        if (!this.lights.has(light)) this.lights.set(light, true);
        light.castShadow = false;
      }
    });
    if (!this.sunMapSize) {
      this.sunMapSize = env.sun.shadow.mapSize.x;
      this.setSunMap(1024);
    }
  }

  private setSunMap(size: number) {
    const shadow = this.engine.env.sun.shadow;
    shadow.mapSize.set(size, size);
    shadow.map?.dispose();
    shadow.map = null;
  }
}
