import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { Input } from './input';
import { CHARACTER_GROUPS, type Physics } from './physics';

const RADIUS = 0.35;
const HEIGHT = 1.8;
const MAX_PITCH = Math.PI / 2 - 0.01;
const FALL_LIMIT = -200;
/** Radians of turn per pixel of mouse movement at sensitivity 1. */
export const BASE_MOUSE_SENSITIVITY = 0.0022;

/** The default distance from feet to eyes; also what a VR player's real height is measured against. */
export const DEFAULT_EYE_HEIGHT = 1.6;

/** What a VR session feeds the player each frame, in place of mouse and keyboard. */
export interface VrDrive {
  /** Left stick, each -1 to 1. */
  forward: number;
  strafe: number;
  /** World yaw the stick is relative to: where the head faces. */
  heading: number;
  /** Radians to turn the body this frame (right stick). */
  turn: number;
  /** Up or down while flying, -1 to 1. */
  lift: number;
  /** How far the player really moved in their room since last frame, in world metres. */
  shiftX: number;
  shiftZ: number;
}

const _move = new THREE.Vector3();
const _target = new THREE.Vector3();

/**
 * First-person character: a kinematic capsule moved through Rapier's character
 * controller, so it walks up steps, slides along walls and shoves loose
 * objects. Nearly everything is a plain public field, because modules written
 * by the AI are meant to reach in and change how the player moves.
 */
export class Player {
  /** Feet position. Read freely; use teleport() to move the player. */
  readonly position = new THREE.Vector3(0, 0, 0);
  readonly velocity = new THREE.Vector3();
  readonly spawn = new THREE.Vector3(0, 0, 0);
  yaw = 0;
  pitch = 0;
  grounded = false;

  speed = 5;
  sprintMultiplier = 1.8;
  jumpSpeed = 7;
  gravity = 20;
  eyeHeight = DEFAULT_EYE_HEIGHT;
  mouseSensitivity = BASE_MOUSE_SENSITIVITY;
  flying = false;
  /** When false the built-in movement and mouse look are off; a module drives the player. */
  controls = true;
  /** When false the engine leaves the camera alone; a module places it. */
  cameraFollow = true;

  /** Set while a VR session runs: what the headset and sticks ask for this frame. */
  vrDrive: (() => VrDrive) | null = null;
  /** In VR: the right hand's pointing ray, which is what the player aims with. Null on a screen. */
  aim: { origin: THREE.Vector3; direction: THREE.Vector3 } | null = null;
  /** In VR: where the head really is and faces. Unused on a screen. */
  readonly head = { position: new THREE.Vector3(), forward: new THREE.Vector3(0, 0, -1) };
  /** Follow the VR controllers, so modules can put things in the player's hands. Idle on a screen. */
  readonly hands = { left: new THREE.Group(), right: new THREE.Group() };

  /** A buzz in a VR controller ("left" or "right"), strength 0 to 1. Does nothing on a screen. */
  haptic: (hand: 'left' | 'right', strength?: number, milliseconds?: number) => void = () => {};

  /** Whether the player is in VR right now. */
  get vr() {
    return this.vrDrive !== null;
  }

  readonly radius = RADIUS;
  readonly height = HEIGHT;
  readonly body: RAPIER.RigidBody;

  private collider: RAPIER.Collider;
  private controller: RAPIER.KinematicCharacterController;

  constructor(
    private physics: Physics,
    private input: Input,
    private camera: THREE.PerspectiveCamera,
  ) {
    const R = physics.RAPIER;
    this.body = physics.world.createRigidBody(
      R.RigidBodyDesc.kinematicPositionBased().setTranslation(0, HEIGHT / 2, 0),
    );
    this.collider = physics.world.createCollider(
      R.ColliderDesc.capsule(HEIGHT / 2 - RADIUS, RADIUS)
        .setActiveCollisionTypes(R.ActiveCollisionTypes.ALL)
        .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS),
      this.body,
    );
    physics.registerPlayer(this.body);

    this.controller = physics.world.createCharacterController(0.02);
    this.controller.setUp({ x: 0, y: 1, z: 0 });
    this.controller.enableAutostep(0.4, 0.2, true);
    this.controller.enableSnapToGround(0.3);
    this.controller.setMaxSlopeClimbAngle(THREE.MathUtils.degToRad(50));
    this.controller.setMinSlopeSlideAngle(THREE.MathUtils.degToRad(40));
    this.controller.setApplyImpulsesToDynamicBodies(true);
    this.controller.setCharacterMass(70);

    this.camera.rotation.order = 'YXZ';
    this.syncCamera();
  }

  teleport(x: number | THREE.Vector3, y?: number, z?: number) {
    if (typeof x === 'object') this.position.copy(x);
    else this.position.set(x, y ?? 0, z ?? 0);
    this.velocity.set(0, 0, 0);
    this.body.setTranslation(
      { x: this.position.x, y: this.position.y + HEIGHT / 2, z: this.position.z },
      true,
    );
    this.physics.followFloor(this.position.x, this.position.z);
    this.syncCamera();
  }

  lookAt(x: number | THREE.Vector3, y?: number, z?: number) {
    if (typeof x === 'object') _target.copy(x);
    else _target.set(x, y ?? 0, z ?? 0);
    const eye = this.getEye();
    const dx = _target.x - eye.x;
    const dy = _target.y - eye.y;
    const dz = _target.z - eye.z;
    this.yaw = Math.atan2(-dx, -dz);
    this.pitch = THREE.MathUtils.clamp(Math.atan2(dy, Math.hypot(dx, dz)), -MAX_PITCH, MAX_PITCH);
    this.syncCamera();
  }

  /**
   * Where the player aims from. On a screen that is the eyes; in VR it is the
   * right hand, so that pointing replaces looking for everything that aims.
   */
  getEye(): THREE.Vector3 {
    return this.aim ? this.aim.origin.clone() : this.getHead();
  }

  /** Unit vector the player is aiming along: the view direction on a screen, the right hand's in VR. */
  getForward(): THREE.Vector3 {
    return this.aim ? this.aim.direction.clone() : this.getHeadForward();
  }

  /** The eyes, wherever the player is aiming. */
  getHead(): THREE.Vector3 {
    if (this.vrDrive) return this.head.position.clone();
    return new THREE.Vector3(this.position.x, this.position.y + this.eyeHeight, this.position.z);
  }

  /** Unit vector the player's head faces. */
  getHeadForward(): THREE.Vector3 {
    if (this.vrDrive) return this.head.forward.clone();
    const cp = Math.cos(this.pitch);
    return new THREE.Vector3(-Math.sin(this.yaw) * cp, Math.sin(this.pitch), -Math.cos(this.yaw) * cp);
  }

  update(dt: number) {
    const active = this.controls && this.input.isActive;
    const drive = this.vrDrive?.() ?? null;

    if (active && drive) {
      this.yaw += drive.turn;
    } else if (active) {
      this.yaw -= this.input.mouseDX * this.mouseSensitivity;
      this.pitch = THREE.MathUtils.clamp(
        this.pitch - this.input.mouseDY * this.mouseSensitivity,
        -MAX_PITCH,
        MAX_PITCH,
      );
    }
    this.input.mouseDX = 0;
    this.input.mouseDY = 0;

    // Wish direction on the ground plane, relative to where the player faces
    // (in VR: where the head faces, which the stick is felt against).
    let forward = 0;
    let strafe = 0;
    if (active && drive) {
      forward = drive.forward;
      strafe = drive.strafe;
    } else if (active) {
      forward = Number(this.input.isDown('KeyW')) - Number(this.input.isDown('KeyS'));
      strafe = Number(this.input.isDown('KeyD')) - Number(this.input.isDown('KeyA'));
    }
    const heading = drive ? drive.heading : this.yaw;
    const sin = Math.sin(heading);
    const cos = Math.cos(heading);
    let wishX = -sin * forward + cos * strafe;
    let wishZ = -cos * forward - sin * strafe;
    const wishLength = Math.hypot(wishX, wishZ);
    if (wishLength > 0) {
      const sprint = active && (this.input.isDown('ShiftLeft') || this.input.isDown('ShiftRight'));
      // A stick can ask for less than full speed; keys always ask for all of it.
      const amount = drive ? Math.min(1, Math.hypot(forward, strafe)) : 1;
      const scale = (this.speed * (sprint ? this.sprintMultiplier : 1) * amount) / wishLength;
      wishX *= scale;
      wishZ *= scale;
    }

    // Ease towards the wish velocity: snappy on the ground, loose in the air,
    // which also lets a module's shove (velocity.x += ...) play out.
    const response = 1 - Math.exp(-(this.grounded || this.flying ? 14 : 3) * dt);
    this.velocity.x += (wishX - this.velocity.x) * response;
    this.velocity.z += (wishZ - this.velocity.z) * response;

    if (this.flying) {
      const keys = Number(this.input.isDown('Space')) - Number(this.input.isDown('KeyC'));
      const lift = active ? THREE.MathUtils.clamp(keys + (drive?.lift ?? 0), -1, 1) : 0;
      this.velocity.y += (lift * this.speed - this.velocity.y) * response;
    } else {
      if (this.grounded && active && this.input.isDown('Space')) {
        this.velocity.y = this.jumpSpeed;
      }
      // While standing, do not press down at all: snap-to-ground keeps the
      // feet planted. Feeding gravity into the controller every frame makes it
      // hitch (it zeroes whole frames of movement) and slowly sink.
      if (this.grounded && this.velocity.y <= 0) this.velocity.y = 0;
      else this.velocity.y -= this.gravity * dt;
    }

    _move.copy(this.velocity).multiplyScalar(dt);
    // Steps the player really took in their room move the body too, and are
    // stopped by walls like any other movement.
    if (drive) {
      _move.x += drive.shiftX;
      _move.z += drive.shiftZ;
    }
    this.controller.computeColliderMovement(
      this.collider,
      _move,
      this.physics.RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
      CHARACTER_GROUPS,
    );
    const moved = this.controller.computedMovement();
    this.position.x += moved.x;
    this.position.y += moved.y;
    this.position.z += moved.z;

    // Bumping a ceiling ends the rise; landing ends the fall.
    if (this.velocity.y > 0 && moved.y < _move.y * 0.5) this.velocity.y = 0;
    this.grounded = !this.flying && this.velocity.y <= 0 && this.controller.computedGrounded();
    if (this.grounded) this.velocity.y = 0;

    if (this.position.y < FALL_LIMIT) {
      this.teleport(this.spawn);
      return;
    }

    this.body.setNextKinematicTranslation({
      x: this.position.x,
      y: this.position.y + HEIGHT / 2,
      z: this.position.z,
    });
    this.physics.followFloor(this.position.x, this.position.z);
    this.syncCamera();
  }

  private syncCamera() {
    // In VR the headset places the camera.
    if (!this.cameraFollow || this.vrDrive) return;
    this.camera.position.set(this.position.x, this.position.y + this.eyeHeight, this.position.z);
    this.camera.rotation.set(this.pitch, this.yaw, 0);
  }
}
