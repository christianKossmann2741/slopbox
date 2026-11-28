import * as THREE from 'three';
import { Environment } from './environment';
import { Input } from './input';
import { Interactions } from './interact';
import { ModuleRuntime } from './modules';
import { Physics } from './physics';
import { BASE_MOUSE_SENSITIVITY, Player } from './player';
import { Props } from './props';

const MAX_FRAME_DT = 0.05;
const SCREENSHOT_MAX_WIDTH = 960;

export interface LookTarget {
  point: THREE.Vector3;
  distance: number;
  /** Module whose object is under the crosshair, or null for the void floor. */
  moduleId: string | null;
}

/** Owns the renderer and the frame loop, and ties the subsystems together. */
export class Engine {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(75, 1, 0.05, 2000);
  readonly renderer: THREE.WebGLRenderer;
  readonly input: Input;
  readonly player: Player;
  readonly env: Environment;
  readonly modules: ModuleRuntime;
  /** What the player holds, carries and throws. */
  readonly props: Props;
  /** What the player operates by pointing or touching. */
  readonly interactions: Interactions;
  /** Seconds of game time since start. */
  time = 0;

  /** Run at the start and end of every frame's update. A VR session uses them to read the headset and place the room. */
  onBeforeFrame: ((dt: number, frame: XRFrame | undefined) => void) | null = null;
  onAfterFrame: ((dt: number) => void) | null = null;

  private lastFrame: number | null = null;
  private raycaster = new THREE.Raycaster();

  static async create(canvas: HTMLCanvasElement, uiRoot: HTMLElement): Promise<Engine> {
    return new Engine(canvas, uiRoot, await Physics.create());
  }

  private constructor(
    readonly canvas: HTMLCanvasElement,
    uiRoot: HTMLElement,
    readonly physics: Physics,
  ) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.NeutralToneMapping;

    this.scene.add(this.camera); // so things parented to the camera (audio listener, held items) render

    this.input = new Input(canvas);
    this.player = new Player(this.physics, this.input, this.camera);
    // Rapier only indexes colliders for queries during a step. Without this
    // the character controller cannot see the floor on the first frame, and
    // the player starts life sunk into it.
    this.physics.step(1 / 60);
    this.env = new Environment(this.scene, this.renderer, this.physics);

    const toasts = document.createElement('div');
    toasts.className = 'toasts';
    uiRoot.append(toasts);
    const toast = (text: string, seconds = 3) => {
      const el = document.createElement('div');
      el.className = 'toast';
      el.textContent = text;
      toasts.append(el);
      setTimeout(() => el.classList.add('leaving'), Math.max(seconds, 0.5) * 1000);
      setTimeout(() => el.remove(), Math.max(seconds, 0.5) * 1000 + 600);
    };
    this.props = new Props(this.player, this.input, this.physics, this.camera);
    this.props.announce = (text) => toast(text, 1.2);
    this.player.haptic = (hand, strength = 0.5, milliseconds = 40) => this.props.haptic(hand, strength, milliseconds);
    this.interactions = new Interactions(this.player, this.input, this.physics, uiRoot);
    this.interactions.triggerFree = () => !this.props.usable('right');
    this.physics.addHands(this.player.hands.left, this.player.hands.right);
    this.modules = new ModuleRuntime({
      scene: this.scene,
      camera: this.camera,
      renderer: this.renderer,
      player: this.player,
      physics: this.physics,
      input: this.input,
      env: this.env,
      props: this.props,
      interactions: this.interactions,
      uiRoot,
      toast,
    });

    window.addEventListener('resize', () => this.resize());
    this.resize();
  }

  /** The player's own comfort settings, from the settings page. */
  applyComfort(options: { mouseSensitivity: number; fov: number }) {
    this.player.mouseSensitivity = BASE_MOUSE_SENSITIVITY * options.mouseSensitivity;
    this.camera.fov = options.fov;
    this.camera.updateProjectionMatrix();
  }

  start() {
    this.renderer.setAnimationLoop((now: number, frame?: XRFrame) => this.frame(now, frame));
  }

  private resize() {
    // While a headset is presenting, it decides the size.
    if (this.renderer.xr.isPresenting) return;
    const width = window.innerWidth;
    const height = window.innerHeight;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / Math.max(height, 1);
    this.camera.updateProjectionMatrix();
  }

  /** Back to drawing on the page after a VR session, which leaves the camera set up for the headset. */
  restoreScreen() {
    this.camera.position.set(0, 0, 0);
    this.camera.quaternion.identity();
    this.camera.scale.set(1, 1, 1);
    this.resize();
    this.player.teleport(this.player.position);
  }

  private frame(now: number, xrFrame?: XRFrame) {
    const dt = this.lastFrame === null ? 0 : Math.min((now - this.lastFrame) / 1000, MAX_FRAME_DT);
    this.lastFrame = now;
    if (dt > 0) {
      this.time += dt;
      this.onBeforeFrame?.(dt, xrFrame);
      this.player.update(dt);
      // Operating something comes before picking something up: both listen to the same key.
      this.interactions.update(dt);
      if (this.interactions.consumed) this.props.cancelGrab();
      this.props.update(dt);
      this.modules.update(dt, this.time);
      this.physics.step(dt);
      this.env.update(this.player.position);
      this.onAfterFrame?.(dt);
    }
    this.renderer.render(this.scene, this.camera);
  }

  /**
   * Render one frame and return it as base64 JPEG (no data: prefix). With no
   * arguments this is the player's view; `from`/`at` give another viewpoint.
   */
  screenshot(view?: { from: THREE.Vector3; at: THREE.Vector3 }): string {
    if (this.renderer.xr.isPresenting) return this.screenshotInVr(view);
    let camera: THREE.PerspectiveCamera = this.camera;
    if (view) {
      camera = new THREE.PerspectiveCamera(this.camera.fov, this.camera.aspect, this.camera.near, this.camera.far);
      camera.position.copy(view.from);
      camera.lookAt(view.at);
      camera.updateMatrixWorld(true);
    }
    this.renderer.render(this.scene, camera);
    // Copy out of the WebGL canvas straight away, while the frame is still in its buffer.
    const source = this.renderer.domElement;
    const scale = Math.min(1, SCREENSHOT_MAX_WIDTH / source.width);
    const copy = document.createElement('canvas');
    copy.width = Math.max(1, Math.round(source.width * scale));
    copy.height = Math.max(1, Math.round(source.height * scale));
    copy.getContext('2d')!.drawImage(source, 0, 0, copy.width, copy.height);
    return copy.toDataURL('image/jpeg', 0.85).split(',')[1];
  }

  /**
   * In VR the page's canvas is not what is being drawn to, so the picture is
   * rendered off to the side: an ordinary flat view from the player's head.
   */
  private screenshotInVr(view?: { from: THREE.Vector3; at: THREE.Vector3 }): string {
    const width = SCREENSHOT_MAX_WIDTH;
    const height = Math.round((width * 9) / 16);
    const camera = new THREE.PerspectiveCamera(75, width / height, this.camera.near, this.camera.far);
    if (view) {
      camera.position.copy(view.from);
      camera.lookAt(view.at);
    } else {
      camera.position.copy(this.player.head.position);
      camera.lookAt(this.player.head.position.clone().add(this.player.head.forward));
    }
    camera.updateMatrixWorld(true);

    const target = new THREE.WebGLRenderTarget(width, height, { colorSpace: THREE.SRGBColorSpace });
    const { renderer } = this;
    const previous = renderer.getRenderTarget();
    renderer.xr.enabled = false;
    renderer.setRenderTarget(target);
    renderer.render(this.scene, camera);
    const pixels = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
    renderer.setRenderTarget(previous);
    renderer.xr.enabled = true;
    target.dispose();

    // Rows come back bottom first.
    const copy = document.createElement('canvas');
    copy.width = width;
    copy.height = height;
    const context = copy.getContext('2d')!;
    const image = context.createImageData(width, height);
    for (let y = 0; y < height; y++) {
      image.data.set(pixels.subarray((height - 1 - y) * width * 4, (height - y) * width * 4), y * width * 4);
    }
    context.putImageData(image, 0, 0);
    return copy.toDataURL('image/jpeg', 0.85).split(',')[1];
  }

  /** What the player is pointing at: the nearest module-made mesh, or the void floor. */
  lookTarget(maxDistance = 300): LookTarget | null {
    this.camera.updateMatrixWorld(true);
    // On a screen that is the crosshair; in VR, the right hand's ray.
    if (this.player.aim) this.raycaster.ray.set(this.player.aim.origin, this.player.aim.direction);
    else this.raycaster.setFromCamera(new THREE.Vector2(0, 0), this.camera);
    this.raycaster.far = maxDistance;
    const { origin, direction } = this.raycaster.ray;

    let best: LookTarget | null = null;
    if (this.env.floorSolid && direction.y < -1e-4 && origin.y > 0) {
      const distance = origin.y / -direction.y;
      if (distance <= maxDistance) {
        best = { point: origin.clone().addScaledVector(direction, distance), distance, moduleId: null };
      }
    }

    const roots = this.scene.children.filter((child) => typeof child.userData.voidModule === 'string');
    let hits: THREE.Intersection[] = [];
    try {
      hits = this.raycaster.intersectObjects(roots, true);
    } catch {
      // A module with exotic geometry must not break world-state reporting.
    }
    for (const hit of hits) {
      if (best && hit.distance >= best.distance) break;
      if (!(hit.object as THREE.Mesh).isMesh || !isVisible(hit.object)) continue;
      best = { point: hit.point.clone(), distance: hit.distance, moduleId: owningModule(hit.object) };
      break;
    }
    return best;
  }
}

function isVisible(object: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = object; o; o = o.parent) {
    if (!o.visible) return false;
  }
  return true;
}

function owningModule(object: THREE.Object3D): string | null {
  for (let o: THREE.Object3D | null = object; o; o = o.parent) {
    if (typeof o.userData.voidModule === 'string') return o.userData.voidModule;
  }
  return null;
}
