import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';

export type BodyType = 'fixed' | 'dynamic' | 'kinematic';
export type ShapeKind = 'auto' | 'box' | 'sphere' | 'cylinder' | 'capsule' | 'hull' | 'mesh';

export interface ContactEvent {
  /** The other object in the contact, or null if it has no scene object (the void floor, the player). */
  other: THREE.Object3D | null;
  isPlayer: boolean;
  /** Set when the other thing is one of the player's hands (in VR). */
  hand: 'left' | 'right' | null;
  started: boolean;
}

export interface BodyOptions {
  type?: BodyType;
  shape?: ShapeKind;
  mass?: number;
  friction?: number;
  restitution?: number;
  linearDamping?: number;
  angularDamping?: number;
  lockRotation?: boolean;
  ccd?: boolean;
  sensor?: boolean;
  onContact?: (event: ContactEvent) => void;
}

export interface RayHit {
  point: THREE.Vector3;
  normal: THREE.Vector3;
  distance: number;
  object: THREE.Object3D | null;
  body: RAPIER.RigidBody | null;
}

interface Entry {
  body: RAPIER.RigidBody;
  object: THREE.Object3D;
  type: BodyType;
  owner: string;
  onContact?: (event: ContactEvent) => void;
}

const ONE = new THREE.Vector3(1, 1, 1);
const MIN_HALF_EXTENT = 0.005;

/**
 * The void floor is two coplanar colliders, because no single one does both jobs:
 *
 * - a vast slab that loose objects rest on wherever they end up, and
 * - a modest slab kept under the player for the character controller, whose
 *   shape casts lose precision against very large shapes (the player visibly
 *   sinks and stutters on anything much over a few hundred metres across).
 *
 * The vast slab sits in its own collision group so the character controller
 * can ignore it (see CHARACTER_GROUPS).
 */
const FAR_FLOOR_GROUP = 0x8000;
const NEAR_FLOOR_HALF_SIZE = 60;
const NEAR_FLOOR_RECENTRE_DISTANCE = 20;
/**
 * The player's hands in VR are solid, so they can push things and set off
 * triggers. They get a group of their own so that the rest of the game can
 * look straight through them where they would only get in the way.
 */
const HAND_GROUP = 0x4000;
const HAND_RADIUS = 0.055;
/** Query groups for the character controller: everything except the vast floor slab and the player's own hands. */
export const CHARACTER_GROUPS = 0xffff0000 + (0xffff & ~FAR_FLOOR_GROUP & ~HAND_GROUP);
/** Query groups for rays (aiming, pointing): everything except the hands. */
const RAY_GROUPS = 0xffff0000 + (0xffff & ~HAND_GROUP);
/** For bodies that are picked up by hand: a hand reaching for one must not knock it away first. */
const IGNORE_HANDS = 0xffff0000 + (0xffff & ~HAND_GROUP);

const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _parentQuat = new THREE.Quaternion();

/**
 * Thin layer over Rapier that keeps rigid bodies and three.js objects in step
 * and remembers which module owns which body, so unloading a module can take
 * its physics with it.
 */
export class Physics {
  readonly RAPIER = RAPIER;
  readonly world: RAPIER.World;
  /** Reports errors thrown by module-supplied contact callbacks. */
  onCallbackError: (owner: string, err: unknown) => void = () => {};

  private events: RAPIER.EventQueue;
  private entries = new Map<number, Entry>();
  private farFloor: RAPIER.Collider;
  private nearFloor: RAPIER.Collider;
  private nearFloorBody: RAPIER.RigidBody;
  private playerBody: RAPIER.RigidBody | null = null;
  private handBodies = new Map<number, 'left' | 'right'>();

  static async create(): Promise<Physics> {
    await RAPIER.init();
    return new Physics();
  }

  private constructor() {
    this.world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    this.events = new RAPIER.EventQueue(true);
    // The void floor: top surface at y = 0.
    const farBody = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -1, 0));
    this.farFloor = this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(100000, 1, 100000).setCollisionGroups(FAR_FLOOR_GROUP * 0x10000 + 0xffff),
      farBody,
    );
    this.nearFloorBody = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -1, 0));
    this.nearFloor = this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(NEAR_FLOOR_HALF_SIZE, 1, NEAR_FLOOR_HALF_SIZE),
      this.nearFloorBody,
    );
  }

  setFloorSolid(solid: boolean) {
    if (this.farFloor.isEnabled() === solid) return;
    this.farFloor.setEnabled(solid);
    this.nearFloor.setEnabled(solid);
  }

  /** Keep the player's patch of floor underneath them. */
  followFloor(x: number, z: number) {
    const centre = this.nearFloorBody.translation();
    if (Math.abs(x - centre.x) < NEAR_FLOOR_RECENTRE_DISTANCE && Math.abs(z - centre.z) < NEAR_FLOOR_RECENTRE_DISTANCE) {
      return;
    }
    this.nearFloorBody.setTranslation({ x: Math.round(x), y: -1, z: Math.round(z) }, false);
  }

  registerPlayer(body: RAPIER.RigidBody) {
    this.playerBody = body;
  }

  /**
   * Give the player's hands a physical presence: small spheres that follow
   * the two objects. They exist from the start and are switched on in VR.
   */
  addHands(left: THREE.Object3D, right: THREE.Object3D) {
    for (const [name, object] of [['left', left], ['right', right]] as const) {
      const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
      this.world.createCollider(
        RAPIER.ColliderDesc.ball(HAND_RADIUS)
          .setCollisionGroups(HAND_GROUP * 0x10000 + 0xffff)
          .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
          .setActiveCollisionTypes(RAPIER.ActiveCollisionTypes.ALL),
        body,
      );
      body.setEnabled(false);
      this.handBodies.set(body.handle, name);
      this.entries.set(body.handle, { body, object, type: 'kinematic', owner: '' });
    }
  }

  setHandsSolid(solid: boolean) {
    for (const handle of this.handBodies.keys()) this.world.getRigidBody(handle)?.setEnabled(solid);
  }

  /** Let hands pass through a body, for things meant to be picked up rather than pushed. */
  ignoreHands(body: RAPIER.RigidBody) {
    for (let i = 0; i < body.numColliders(); i++) body.collider(i).setCollisionGroups(IGNORE_HANDS);
  }

  add(object: THREE.Object3D, options: BodyOptions = {}, owner = ''): RAPIER.RigidBody {
    if (!object || !(object as THREE.Object3D).isObject3D) {
      throw new Error('physics.add: first argument must be a THREE.Object3D');
    }
    const type = options.type ?? 'fixed';
    if (type !== 'fixed' && type !== 'dynamic' && type !== 'kinematic') {
      throw new Error(`physics.add: unknown type "${String(type)}" (use "fixed", "dynamic" or "kinematic")`);
    }

    const meshes: THREE.Mesh[] = [];
    object.updateWorldMatrix(true, true);
    object.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (mesh.isMesh && mesh.geometry?.getAttribute('position')) meshes.push(mesh);
    });
    if (meshes.length === 0) {
      throw new Error('physics.add: the object contains no mesh geometry to build a collider from');
    }

    object.matrixWorld.decompose(_pos, _quat, _scale);
    const desc =
      type === 'dynamic'
        ? RAPIER.RigidBodyDesc.dynamic()
        : type === 'kinematic'
          ? RAPIER.RigidBodyDesc.kinematicPositionBased()
          : RAPIER.RigidBodyDesc.fixed();
    desc.setTranslation(_pos.x, _pos.y, _pos.z).setRotation(_quat);
    if (options.linearDamping !== undefined) desc.setLinearDamping(options.linearDamping);
    if (options.angularDamping !== undefined) desc.setAngularDamping(options.angularDamping);
    if (options.ccd) desc.setCcdEnabled(true);
    if (options.lockRotation) desc.lockRotations();

    // Colliders are expressed in the body's frame: the object's world position
    // and rotation, without its scale (scale is baked into each shape).
    const bodyInverse = new THREE.Matrix4().compose(_pos, _quat, ONE).invert();
    const colliders: RAPIER.ColliderDesc[] = [];
    for (const mesh of meshes) {
      const relative = new THREE.Matrix4().multiplyMatrices(bodyInverse, mesh.matrixWorld);
      const collider = buildCollider(mesh, relative, options.shape ?? 'auto', type);
      if (collider) colliders.push(collider);
    }
    if (colliders.length === 0) {
      throw new Error('physics.add: could not build a collider (degenerate geometry?)');
    }

    const body = this.world.createRigidBody(desc);
    for (const collider of colliders) {
      if (options.mass !== undefined) collider.setMass(Math.max(options.mass, 0) / colliders.length);
      if (options.friction !== undefined) collider.setFriction(options.friction);
      if (options.restitution !== undefined) collider.setRestitution(options.restitution);
      if (options.sensor) collider.setSensor(true);
      if (options.onContact) {
        collider.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
        // Let fixed and kinematic bodies report contacts with each other too
        // (a static trigger zone touching the kinematic player, for instance).
        collider.setActiveCollisionTypes(RAPIER.ActiveCollisionTypes.ALL);
      }
      this.world.createCollider(collider, body);
    }

    this.entries.set(body.handle, { body, object, type, owner, onContact: options.onContact });
    return body;
  }

  /** The body that was given to this object, if it has one. */
  bodyOf(object: THREE.Object3D): RAPIER.RigidBody | null {
    for (const entry of this.entries.values()) if (entry.object === object) return entry.body;
    return null;
  }

  /**
   * Hand a body over between being carried (it follows its object) and being
   * loose (physics moves it). Used when the player picks something up and
   * lets it go again.
   */
  setCarried(body: RAPIER.RigidBody, carried: boolean, velocity?: THREE.Vector3) {
    const entry = this.entries.get(body.handle);
    if (!entry || entry.body !== body) return;
    entry.type = carried ? 'kinematic' : 'dynamic';
    body.setBodyType(carried ? RAPIER.RigidBodyType.KinematicPositionBased : RAPIER.RigidBodyType.Dynamic, true);
    if (!carried) {
      // It starts from wherever the hand left it, moving as the hand moved.
      entry.object.updateWorldMatrix(true, false);
      entry.object.matrixWorld.decompose(_pos, _quat, _scale);
      body.setTranslation(_pos, true);
      body.setRotation(_quat, true);
      body.setLinvel(velocity ?? { x: 0, y: 0, z: 0 }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
  }

  remove(body: RAPIER.RigidBody | null | undefined) {
    if (!body) return;
    const entry = this.entries.get(body.handle);
    if (!entry || entry.body !== body) return;
    this.entries.delete(body.handle);
    this.world.removeRigidBody(body);
  }

  removeOwned(owner: string) {
    for (const entry of [...this.entries.values()]) {
      if (entry.owner === owner) this.remove(entry.body);
    }
  }

  raycast(origin: THREE.Vector3, direction: THREE.Vector3, maxDistance = 100): RayHit | null {
    const dir = _pos.copy(direction);
    if (dir.lengthSq() === 0) return null;
    dir.normalize();
    const ray = new RAPIER.Ray(origin, { x: dir.x, y: dir.y, z: dir.z });
    const hit = this.world.castRayAndGetNormal(
      ray,
      maxDistance,
      true,
      undefined,
      RAY_GROUPS,
      undefined,
      this.playerBody ?? undefined,
    );
    if (!hit) return null;
    const distance = hit.timeOfImpact;
    const body = hit.collider.parent();
    return {
      point: new THREE.Vector3(origin.x + dir.x * distance, origin.y + dir.y * distance, origin.z + dir.z * distance),
      normal: new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z),
      distance,
      object: body ? (this.entries.get(body.handle)?.object ?? null) : null,
      body,
    };
  }

  step(dt: number) {
    // Kinematic bodies follow their scene object: modules animate the object,
    // the body is carried along so it pushes things correctly.
    for (const entry of this.entries.values()) {
      if (entry.type !== 'kinematic' || !entry.body.isEnabled()) continue;
      entry.object.updateWorldMatrix(true, false);
      entry.object.matrixWorld.decompose(_pos, _quat, _scale);
      entry.body.setNextKinematicTranslation(_pos);
      entry.body.setNextKinematicRotation(_quat);
    }

    this.world.timestep = dt;
    this.world.step(this.events);

    // Dynamic bodies drive their scene object.
    for (const entry of this.entries.values()) {
      if (entry.type !== 'dynamic' || entry.body.isSleeping()) continue;
      const t = entry.body.translation();
      const r = entry.body.rotation();
      const { object } = entry;
      object.position.set(t.x, t.y, t.z);
      object.quaternion.set(r.x, r.y, r.z, r.w);
      const parent = object.parent;
      if (parent) {
        parent.updateWorldMatrix(true, false);
        parent.worldToLocal(object.position);
        parent.getWorldQuaternion(_parentQuat);
        object.quaternion.premultiply(_parentQuat.invert());
      }
    }

    this.events.drainCollisionEvents((handleA, handleB, started) => {
      const bodyA = this.world.getCollider(handleA)?.parent() ?? null;
      const bodyB = this.world.getCollider(handleB)?.parent() ?? null;
      this.notify(bodyA, bodyB, started);
      this.notify(bodyB, bodyA, started);
    });
  }

  private notify(self: RAPIER.RigidBody | null, other: RAPIER.RigidBody | null, started: boolean) {
    if (!self) return;
    const entry = this.entries.get(self.handle);
    if (!entry?.onContact) return;
    const isPlayer = !!other && !!this.playerBody && other.handle === this.playerBody.handle;
    const hand = other ? (this.handBodies.get(other.handle) ?? null) : null;
    const otherObject = other && !isPlayer ? (this.entries.get(other.handle)?.object ?? null) : null;
    try {
      entry.onContact({ other: otherObject, isPlayer, hand, started });
    } catch (err) {
      this.onCallbackError(entry.owner, err);
    }
  }
}

function resolveShape(mesh: THREE.Mesh, shape: ShapeKind, type: BodyType): Exclude<ShapeKind, 'auto'> {
  if (shape !== 'auto') return shape;
  const params = (mesh.geometry as { parameters?: Record<string, number> }).parameters;
  switch (mesh.geometry.type) {
    case 'BoxGeometry':
      return 'box';
    case 'SphereGeometry':
      return 'sphere';
    case 'CapsuleGeometry':
      return 'capsule';
    case 'CylinderGeometry':
      return params && params.radiusTop === params.radiusBottom ? 'cylinder' : 'hull';
    default:
      // Exact triangles are only dependable on bodies that do not tumble.
      return type === 'dynamic' ? 'hull' : 'mesh';
  }
}

function buildCollider(
  mesh: THREE.Mesh,
  relative: THREE.Matrix4,
  shape: ShapeKind,
  type: BodyType,
): RAPIER.ColliderDesc | null {
  const position = new THREE.Vector3();
  const rotation = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  relative.decompose(position, rotation, scale);
  scale.set(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z));

  const geometry = mesh.geometry;
  const params = (geometry as { parameters?: Record<string, number> }).parameters ?? {};
  const kind = resolveShape(mesh, shape, type);
  let desc: RAPIER.ColliderDesc | null = null;
  // Offset of the shape's centre from the mesh origin, in mesh-local units.
  const centre = new THREE.Vector3();

  if (kind === 'hull' || kind === 'mesh') {
    const attr = geometry.getAttribute('position');
    const vertices = new Float32Array(attr.count * 3);
    for (let i = 0; i < attr.count; i++) {
      vertices[i * 3] = attr.getX(i) * scale.x;
      vertices[i * 3 + 1] = attr.getY(i) * scale.y;
      vertices[i * 3 + 2] = attr.getZ(i) * scale.z;
    }
    if (kind === 'hull') {
      desc = RAPIER.ColliderDesc.convexHull(vertices);
    } else {
      const indices = geometry.index
        ? Uint32Array.from(geometry.index.array)
        : Uint32Array.from({ length: attr.count - (attr.count % 3) }, (_, i) => i);
      if (indices.length >= 3) desc = RAPIER.ColliderDesc.trimesh(vertices, indices);
    }
  }

  if (!desc) {
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const box = geometry.boundingBox!;
    const size = box.getSize(new THREE.Vector3());
    box.getCenter(centre);
    const radial = Math.max(scale.x, scale.z);

    if (kind === 'sphere') {
      const radius = (params.radius ?? Math.max(size.x, size.y, size.z) / 2) * Math.max(scale.x, scale.y, scale.z);
      desc = RAPIER.ColliderDesc.ball(Math.max(radius, MIN_HALF_EXTENT));
    } else if (kind === 'cylinder') {
      const radius = (params.radiusTop ?? Math.max(size.x, size.z) / 2) * radial;
      const half = ((params.height ?? size.y) * scale.y) / 2;
      desc = RAPIER.ColliderDesc.cylinder(Math.max(half, MIN_HALF_EXTENT), Math.max(radius, MIN_HALF_EXTENT));
    } else if (kind === 'capsule') {
      const radius = params.radius ?? Math.max(size.x, size.z) / 2;
      // CapsuleGeometry's middle section is `height` (called `length` in older three.js).
      const middle = params.height ?? params.length ?? Math.max(size.y - radius * 2, 0);
      desc = RAPIER.ColliderDesc.capsule(
        Math.max((middle * scale.y) / 2, MIN_HALF_EXTENT),
        Math.max(radius * radial, MIN_HALF_EXTENT),
      );
    } else {
      // 'box', and the fallback for a hull or mesh that could not be built.
      desc = RAPIER.ColliderDesc.cuboid(
        Math.max((size.x * scale.x) / 2, MIN_HALF_EXTENT),
        Math.max((size.y * scale.y) / 2, MIN_HALF_EXTENT),
        Math.max((size.z * scale.z) / 2, MIN_HALF_EXTENT),
      );
    }
    position.add(centre.multiply(scale).applyQuaternion(rotation));
  }

  return desc.setTranslation(position.x, position.y, position.z).setRotation(rotation);
}
