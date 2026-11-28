import * as THREE from 'three';
import { HTMLMesh } from 'three/addons/interactive/HTMLMesh.js';

/**
 * What the player reads in VR. A headset shows only what is drawn in 3D, so
 * everything the page normally shows as web elements is redrawn here:
 *
 * - the chat log, on a small panel above the left hand;
 * - a caption in front of the player for the newest line, so nothing is missed
 *   while the hand is down;
 * - the HUDs and toasts that modules put on screen, on a see-through sheet
 *   floating in view.
 */

const INK = '#16171a';
const INK_SOFT = 'rgba(22, 23, 26, 0.62)';
const DANGER = '#b3261e';
const PANEL = 'rgba(255, 255, 255, 0.9)';
const SANS = '-apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif';
const MONO = 'ui-monospace, Menlo, Consolas, "Droid Sans Mono", monospace';

interface Line {
  text: string;
  kind: 'user' | 'ai' | 'activity' | 'note' | 'error' | 'voice';
  /** Shown on the hand panel only, never as a caption. */
  quiet?: boolean;
}

function wrap(context: CanvasRenderingContext2D, text: string, width: number, maxLines: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (line && context.measureText(next).width > width) {
      out.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) out.push(line);
  if (out.length > maxLines) {
    out.length = maxLines;
    out[maxLines - 1] = out[maxLines - 1].replace(/.{0,3}$/, '…');
  }
  return out;
}

function roundedPanel(context: CanvasRenderingContext2D, width: number, height: number, radius: number) {
  context.clearRect(0, 0, width, height);
  context.fillStyle = PANEL;
  context.beginPath();
  context.roundRect(2, 2, width - 4, height - 4, radius);
  context.fill();
  // An edge, so the panel reads against the white void as well as against a night sky.
  context.strokeStyle = 'rgba(22, 23, 26, 0.22)';
  context.lineWidth = 3;
  context.stroke();
}

function style(context: CanvasRenderingContext2D, line: Line, size: number) {
  context.font = `${line.kind === 'ai' || line.kind === 'voice' ? 500 : 400} ${size}px ${line.kind === 'activity' ? MONO : SANS}`;
  context.fillStyle = line.kind === 'error' ? DANGER : line.kind === 'ai' || line.kind === 'voice' ? INK : INK_SOFT;
}

/** A canvas shown on a flat sheet. */
class Sheet {
  readonly mesh: THREE.Mesh;
  readonly canvas = document.createElement('canvas');
  readonly context: CanvasRenderingContext2D;
  private texture: THREE.CanvasTexture;

  constructor(pixelsWide: number, pixelsHigh: number, metresWide: number) {
    this.canvas.width = pixelsWide;
    this.canvas.height = pixelsHigh;
    this.context = this.canvas.getContext('2d')!;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(metresWide, (metresWide * pixelsHigh) / pixelsWide),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, toneMapped: false, fog: false, depthTest: false }),
    );
    this.mesh.renderOrder = 1000;
  }

  changed() {
    this.texture.needsUpdate = true;
  }

  dispose() {
    this.texture.dispose();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}

export class VrPanels {
  /** Goes on the left hand. */
  readonly wrist: THREE.Object3D;
  /** Floats in view; place it at the head each frame with follow(). */
  readonly view = new THREE.Group();

  private wristSheet = new Sheet(640, 448, 0.26);
  private captionSheet = new Sheet(1024, 176, 0.9);
  private hud: HTMLMesh | null = null;
  private hudDirty = true;
  private hudTimer = 0;
  private observers: MutationObserver[] = [];
  private lines: Line[] = [];
  private voice = '';
  private voiceIsError = false;
  private logDirty = true;
  private captionUntil = 0;
  private captionLine: Line | null = null;
  private clock = 0;
  private viewYaw: number | null = null;
  private following = false;

  constructor(
    private chatLog: HTMLElement,
    private moduleUi: HTMLElement,
  ) {
    this.wrist = this.wristSheet.mesh;
    this.captionSheet.mesh.position.set(0, -0.38, -1.25);
    this.captionSheet.mesh.rotation.x = -0.25;
    this.captionSheet.mesh.visible = false;
    this.view.add(this.captionSheet.mesh);

    const logObserver = new MutationObserver(() => (this.logDirty = true));
    logObserver.observe(chatLog, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] });
    const uiObserver = new MutationObserver(() => (this.hudDirty = true));
    uiObserver.observe(moduleUi, { childList: true, subtree: true, characterData: true, attributes: true });
    this.observers.push(logObserver, uiObserver);
  }

  /** The line about the microphone: listening, what was heard, or why it cannot hear. */
  setVoice(text: string, isError = false) {
    this.voice = text;
    this.voiceIsError = isError;
    this.logDirty = true;
    if (text) this.caption({ text, kind: isError ? 'error' : 'voice' }, isError ? 6 : 30);
  }

  private caption(line: Line, seconds: number) {
    this.captionLine = line;
    this.captionUntil = this.clock + seconds;
    const { context, canvas } = this.captionSheet;
    roundedPanel(context, canvas.width, canvas.height, 36);
    style(context, line, 40);
    context.textBaseline = 'middle';
    context.textAlign = 'center';
    const rows = wrap(context, line.text, canvas.width - 96, 3);
    rows.forEach((row, i) => context.fillText(row, canvas.width / 2, canvas.height / 2 + (i - (rows.length - 1) / 2) * 50));
    this.captionSheet.changed();
  }

  private readLog(): Line[] {
    const out: Line[] = [];
    for (const node of this.chatLog.querySelectorAll<HTMLElement>('.entry')) {
      const text = node.textContent?.trim() ?? '';
      if (!text || node.classList.contains('pending')) continue;
      const kind: Line['kind'] = node.classList.contains('user')
        ? 'user'
        : node.classList.contains('ai')
          ? 'ai'
          : node.classList.contains('activity')
            ? node.classList.contains('failed')
              ? 'error'
              : 'activity'
            : node.classList.contains('error')
              ? 'error'
              : 'note';
      out.push({ text: kind === 'user' ? `› ${text}` : text, kind, quiet: node.classList.contains('stat') });
    }
    return out;
  }

  private drawWrist() {
    const { context, canvas } = this.wristSheet;
    roundedPanel(context, canvas.width, canvas.height, 34);
    context.textBaseline = 'alphabetic';
    context.textAlign = 'left';
    const margin = 30;
    const width = canvas.width - margin * 2;

    // The voice line sits at the bottom; the log fills upward from it, newest last.
    const voice: Line = { text: this.voice || 'Hold the left trigger and speak', kind: this.voiceIsError ? 'error' : this.voice ? 'voice' : 'note' };
    style(context, voice, 25);
    const voiceRows = wrap(context, voice.text, width, 2);
    let y = canvas.height - margin - (voiceRows.length - 1) * 32;
    voiceRows.forEach((row, i) => context.fillText(row, margin, y + i * 32));
    y -= 22;
    context.fillStyle = 'rgba(22, 23, 26, 0.1)';
    context.fillRect(margin, y - 8, width, 2);
    y -= 26;

    for (let i = this.lines.length - 1; i >= 0 && y > margin + 20; i--) {
      const line = this.lines[i];
      const size = line.kind === 'ai' ? 25 : 21;
      style(context, line, size);
      const rows = wrap(context, line.text, width, line.kind === 'ai' ? 4 : 2);
      for (let r = rows.length - 1; r >= 0 && y > margin + 12; r--) {
        context.fillText(rows[r], margin, y);
        y -= size + 7;
      }
      y -= 7;
    }
    this.wristSheet.changed();
  }

  /** Redraw what changed. Call every frame; the costly parts run a few times a second at most. */
  update(dt: number) {
    this.clock += dt;

    if (this.logDirty) {
      this.logDirty = false;
      const lines = this.readLog();
      // The caption is for what the AI says and does, not for the timing line that follows it.
      const spoken = (list: Line[]) => list.filter((line) => !line.quiet);
      const newest = spoken(lines).pop();
      const before = spoken(this.lines).pop();
      if (newest && newest.kind !== 'user' && (newest.text !== before?.text || spoken(lines).length !== spoken(this.lines).length)) {
        this.caption(newest, newest.kind === 'ai' ? 9 : 5);
      }
      this.lines = lines;
      this.drawWrist();
    }
    this.captionSheet.mesh.visible = this.captionLine !== null && this.clock < this.captionUntil;

    // Module HUDs: the page's own overlay, drawn to a sheet. Redrawing means
    // re-rendering every element, so however often modules touch it, a few
    // times a second is what it gets.
    this.hudTimer -= dt;
    if (this.hudDirty && this.hudTimer <= 0) {
      this.hudDirty = false;
      this.hudTimer = 0.2;
      const hasContent =
        [...this.moduleUi.querySelectorAll<HTMLElement>('.module-ui, .toasts')].some((el) => el.childElementCount > 0) ||
        this.moduleUi.querySelector('.interact-hint:not([hidden])') !== null;
      if (hasContent && !this.hud && this.moduleUi.offsetWidth > 0) {
        this.hud = new HTMLMesh(this.moduleUi);
        // It watches the page itself and redraws on every change; here that is paced instead.
        (this.hud.material as unknown as { map: { observer: MutationObserver } }).map.observer.disconnect();
        const material = this.hud.material as THREE.MeshBasicMaterial;
        material.depthTest = false;
        material.fog = false;
        this.hud.renderOrder = 999;
        // The whole screen-sized overlay becomes a sheet about 50 degrees wide.
        const metres = 1.3;
        this.hud.scale.setScalar(metres / (this.moduleUi.offsetWidth * 0.001));
        this.hud.position.set(0, 0.02, -1.4);
        this.view.add(this.hud);
      } else if (this.hud) {
        this.hud.visible = hasContent;
        if (hasContent) (this.hud.material as unknown as { map: { update(): void } }).map.update();
      }
    }
  }

  /**
   * Keep the floating sheet in front of the player without pinning it to the
   * face: it stays where it is while they look around a little, and swings
   * round once they have turned well away.
   */
  follow(dt: number, head: THREE.Vector3, headYaw: number) {
    this.view.position.copy(head);
    if (this.viewYaw === null) this.viewYaw = headYaw;
    const off = Math.atan2(Math.sin(headYaw - this.viewYaw), Math.cos(headYaw - this.viewYaw));
    if (Math.abs(off) > 0.6) this.following = true;
    if (this.following) {
      this.viewYaw += off * Math.min(1, dt * 5);
      if (Math.abs(off) < 0.05) this.following = false;
    }
    this.view.rotation.set(0, this.viewYaw, 0);
  }

  dispose() {
    for (const observer of this.observers) observer.disconnect();
    this.wristSheet.dispose();
    this.captionSheet.dispose();
    this.hud?.dispose();
    this.view.removeFromParent();
    this.wrist.removeFromParent();
  }
}
