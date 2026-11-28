import * as THREE from 'three';
import type { Physics } from './physics';

export interface EnvSettings {
  background?: THREE.ColorRepresentation | THREE.Texture | null;
  fog?: { color?: THREE.ColorRepresentation; near?: number; far?: number; density?: number } | null;
  sun?: {
    color?: THREE.ColorRepresentation;
    intensity?: number;
    /** Points from the ground towards the sun. */
    direction?: [number, number, number] | THREE.Vector3;
    castShadow?: boolean;
  };
  ambient?: {
    skyColor?: THREE.ColorRepresentation;
    groundColor?: THREE.ColorRepresentation;
    intensity?: number;
  };
  floor?: { visible?: boolean; solid?: boolean };
  exposure?: number;
}

const DEFAULTS = {
  background: 0xffffff as THREE.ColorRepresentation | THREE.Texture,
  fog: null as EnvSettings['fog'],
  sun: { color: 0xffffff as THREE.ColorRepresentation, intensity: 2.4, direction: [0.45, 1, 0.3], castShadow: true },
  ambient: {
    skyColor: 0xffffff as THREE.ColorRepresentation,
    groundColor: 0xdfe3ea as THREE.ColorRepresentation,
    intensity: 1.5,
  },
  floor: { visible: true, solid: true },
  exposure: 1,
};

const SHADOW_RANGE = 45;
const SUN_DISTANCE = 120;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The look of the world itself: sky colour, fog, light, and the void floor.
 *
 * Modules never set these directly. Each module contributes an override, and
 * the visible environment is the defaults with every live module's override
 * applied in load order. Unloading a module drops its override, so the world
 * always falls back cleanly, all the way to the white void.
 */
export class Environment {
  readonly sun: THREE.DirectionalLight;
  readonly ambient: THREE.HemisphereLight;
  readonly floor: THREE.Mesh;

  private overrides = new Map<string, EnvSettings>();
  private sunDirection = new THREE.Vector3();

  constructor(
    private scene: THREE.Scene,
    private renderer: THREE.WebGLRenderer,
    private physics: Physics,
  ) {
    this.ambient = new THREE.HemisphereLight();
    scene.add(this.ambient);

    this.sun = new THREE.DirectionalLight();
    this.sun.shadow.mapSize.set(2048, 2048);
    const cam = this.sun.shadow.camera;
    cam.left = cam.bottom = -SHADOW_RANGE;
    cam.right = cam.top = SHADOW_RANGE;
    cam.near = 1;
    cam.far = SUN_DISTANCE * 2;
    this.sun.shadow.bias = -0.0002;
    this.sun.shadow.normalBias = 0.03;
    scene.add(this.sun, this.sun.target);

    // The void floor draws nothing but the shadows that fall on it.
    this.floor = new THREE.Mesh(
      new THREE.PlaneGeometry(600, 600).rotateX(-Math.PI / 2),
      sunShadowMaterial(0.16),
    );
    this.floor.receiveShadow = true;
    this.floor.name = 'void-floor';
    scene.add(this.floor);

    this.apply();
  }

  /** Merge `settings` into the override owned by `owner`. */
  set(owner: string, settings: EnvSettings) {
    if (!isObject(settings)) throw new Error('env.set: expected a settings object');
    const current = this.overrides.get(owner) ?? {};
    const next: EnvSettings = { ...current, ...settings };
    for (const key of ['sun', 'ambient', 'floor'] as const) {
      if (isObject(settings[key])) {
        (next as Record<string, unknown>)[key] = { ...(current[key] ?? {}), ...settings[key] };
      } else if (key in settings) {
        (next as Record<string, unknown>)[key] = current[key];
      }
    }
    this.overrides.set(owner, next);
    this.apply();
  }

  clear(owner: string) {
    if (this.overrides.delete(owner)) this.apply();
  }

  get floorSolid() {
    return this.resolve().floor.solid;
  }

  /** Keep the sun's shadow and the floor centred on the player; both are finite. */
  update(focus: THREE.Vector3) {
    const x = Math.round(focus.x);
    const z = Math.round(focus.z);
    this.floor.position.set(x, 0, z);
    this.sun.target.position.set(x, focus.y, z);
    this.sun.position.copy(this.sun.target.position).addScaledVector(this.sunDirection, SUN_DISTANCE);
  }

  private resolve() {
    const out = {
      background: DEFAULTS.background,
      fog: DEFAULTS.fog,
      sun: { ...DEFAULTS.sun },
      ambient: { ...DEFAULTS.ambient },
      floor: { ...DEFAULTS.floor },
      exposure: DEFAULTS.exposure,
    };
    for (const override of this.overrides.values()) {
      if (override.background != null) out.background = override.background;
      if ('fog' in override) out.fog = override.fog ?? null;
      if (override.sun) Object.assign(out.sun, definedOnly(override.sun));
      if (override.ambient) Object.assign(out.ambient, definedOnly(override.ambient));
      if (override.floor) Object.assign(out.floor, definedOnly(override.floor));
      if (typeof override.exposure === 'number') out.exposure = override.exposure;
    }
    return out;
  }

  private apply() {
    const env = this.resolve();

    this.scene.background = (env.background as THREE.Texture).isTexture
      ? (env.background as THREE.Texture)
      : new THREE.Color(env.background as THREE.ColorRepresentation);

    if (!env.fog) {
      this.scene.fog = null;
    } else if (typeof env.fog.density === 'number') {
      this.scene.fog = new THREE.FogExp2(new THREE.Color(env.fog.color ?? 0xffffff), env.fog.density);
    } else {
      this.scene.fog = new THREE.Fog(new THREE.Color(env.fog.color ?? 0xffffff), env.fog.near ?? 10, env.fog.far ?? 120);
    }

    this.sun.color.set(env.sun.color);
    this.sun.intensity = env.sun.intensity;
    this.sun.castShadow = env.sun.castShadow;
    const dir = env.sun.direction as [number, number, number] | THREE.Vector3;
    if (Array.isArray(dir)) this.sunDirection.set(dir[0], dir[1], dir[2]);
    else this.sunDirection.copy(dir);
    if (this.sunDirection.lengthSq() === 0) this.sunDirection.set(0, 1, 0);
    this.sunDirection.normalize();

    this.ambient.color.set(env.ambient.skyColor);
    this.ambient.groundColor.set(env.ambient.groundColor);
    this.ambient.intensity = env.ambient.intensity;

    this.floor.visible = env.floor.visible;
    this.physics.setFloorSolid(env.floor.solid);
    this.renderer.toneMappingExposure = env.exposure;
  }
}

/**
 * A shadow-catcher that listens to directional lights only.
 *
 * Stock ShadowMaterial darkens wherever any shadow-casting light is blocked,
 * however faint that light is. In the void that goes badly wrong: a campfire's
 * point light, hidden behind its own ring of stones, would paint the whole
 * floor around it grey. Sunlight is the only light strong enough to leave a
 * shadow on pure white, so spot and point lights are compiled out here.
 */
function sunShadowMaterial(opacity: number): THREE.ShadowMaterial {
  const material = new THREE.ShadowMaterial({ opacity });
  const sunOnly = THREE.ShaderChunk.shadowmask_pars_fragment.replace(
    /#if NUM_(?:SPOT|POINT)_LIGHT_SHADOWS > 0[^\n]*/g,
    '#if 0',
  );
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <shadowmask_pars_fragment>', sunOnly);
  };
  return material;
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null)) as Partial<T>;
}
