import type { ActivityState, AgentView } from '../ai/agent';

export interface ChatOptions {
  canvas: HTMLCanvasElement;
  /** A plain message for the AI. */
  onMessage(text: string): void;
  /** A /command. Returns false if the command is unknown. */
  onCommand(name: string, arg: string): boolean;
  /** Fired whenever the player gains or loses control of the game (pointer lock). */
  onControlChange(inControl: boolean): void;
}

const LINGER_MS = 9000;
const MAX_ENTRIES = 200;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * The only fixed UI in the game: a chat log that surfaces while something is
 * happening and fades away afterwards, plus the line you type into. It also
 * owns the hand-over between "playing" (pointer locked) and "talking".
 */
export class ChatView implements AgentView {
  private root = el('div', 'chat');
  private log = el('div', 'chat-log');
  private form = el('form', 'chat-form');
  private field = el('input', 'chat-field');
  private pendingDot = el('div', 'entry pending');
  private hint = el('div', 'hint');
  private crosshair = el('div', 'crosshair');

  private isOpen = false;
  private busy = false;
  private currentText: HTMLElement | null = null;
  private activities = new Map<string, { node: HTMLElement; quiet: boolean }>();
  /** Entries created during the turn in progress, so a retried turn can be wiped. */
  private partial: HTMLElement[] = [];
  private lingerTimer: ReturnType<typeof setTimeout> | undefined;
  private history: string[] = [];
  private historyIndex = -1;
  private everLocked = false;
  /** True while the menu is up: the chat shortcut and the hint stand down. */
  private suspended = false;

  constructor(private options: ChatOptions) {
    this.field.type = 'text';
    this.field.placeholder = 'ask for anything';
    this.field.autocomplete = 'off';
    this.field.spellcheck = false;
    this.field.setAttribute('aria-label', 'Message to the AI');
    this.form.append(el('span', 'chat-caret', '›'), this.field);
    this.pendingDot.append(el('span', ''), el('span', ''), el('span', ''));
    this.root.append(this.log, this.form);
    document.body.append(this.root, this.hint, this.crosshair);
    this.refreshHint();

    this.form.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submit();
    });

    this.field.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close(true);
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (this.history.length === 0) return;
        e.preventDefault();
        const step = e.key === 'ArrowUp' ? 1 : -1;
        this.historyIndex = Math.max(-1, Math.min(this.history.length - 1, this.historyIndex + step));
        this.field.value = this.historyIndex < 0 ? '' : this.history[this.history.length - 1 - this.historyIndex];
      }
    });

    window.addEventListener('keydown', (e) => {
      if (this.isOpen || this.suspended || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.code === 'KeyT' || e.code === 'Enter' || e.code === 'Slash') {
        e.preventDefault();
        this.open(e.code === 'Slash' ? '/' : '');
      }
    });

    options.canvas.addEventListener('click', () => {
      if (this.isOpen) this.close(false);
      this.lock();
    });

    document.addEventListener('pointerlockchange', () => {
      const locked = document.pointerLockElement === options.canvas;
      if (locked) this.everLocked = true;
      document.body.classList.toggle('playing', locked);
      options.onControlChange(locked);
      this.refreshHint();
    });
  }

  // --- AgentView ---------------------------------------------------------

  setBusy(busy: boolean) {
    this.busy = busy;
    this.refreshPending();
    this.wake();
  }

  appendText(delta: string) {
    if (!this.currentText) {
      this.currentText = this.add('entry ai', '');
      this.partial.push(this.currentText);
    }
    this.currentText.textContent += delta;
    this.refreshPending();
    this.scrollToEnd();
  }

  endText() {
    if (this.currentText && !this.currentText.textContent?.trim()) this.currentText.remove();
    this.currentText = null;
    this.refreshPending();
  }

  commit() {
    this.endText();
    this.partial = [];
  }

  discardPartial() {
    for (const node of this.partial) node.remove();
    this.partial = [];
    this.currentText = null;
    for (const [key, entry] of this.activities) {
      if (entry.node.classList.contains('active')) {
        entry.node.remove();
        this.activities.delete(key);
      }
    }
    this.refreshPending();
  }

  activity(key: string, text: string, state: ActivityState, quiet = false, group: string | null = null) {
    let entry = this.activities.get(key);
    if (!entry) {
      const node = this.add('entry activity', '');
      node.append(el('span', 'glyph'), el('span', 'label'));
      entry = { node, quiet };
      this.activities.set(key, entry);
    }
    const { node } = entry;
    if (group && node.dataset.group !== group) {
      node.dataset.group = group;
      // This line now speaks for the module: retire the finished line it
      // follows up on, looking back as far as the player's last message.
      for (let other = node.previousElementSibling as HTMLElement | null; other; ) {
        if (other.classList.contains('user')) break;
        const before = other.previousElementSibling as HTMLElement | null;
        if (other.dataset.group === group && !other.classList.contains('active')) other.remove();
        other = before;
      }
    }
    if (state !== 'active' && quiet) {
      node.remove();
      this.activities.delete(key);
    } else {
      node.classList.toggle('active', state === 'active');
      node.classList.toggle('failed', state === 'failed');
      node.querySelector('.glyph')!.textContent = state === 'failed' ? '×' : '✦';
      node.querySelector('.label')!.textContent = text;
      if (state !== 'active') this.activities.delete(key);
    }
    this.refreshPending();
    this.scrollToEnd();
  }

  note(text: string, kind: 'info' | 'error' | 'stat' = 'info') {
    this.add(`entry note ${kind}`, text);
  }

  /** Stand down while another overlay (the menu) has the keyboard. */
  setSuspended(suspended: boolean) {
    this.suspended = suspended;
    if (suspended) this.close(false);
    this.refreshHint();
  }

  // --- Opening, closing, sending ------------------------------------------

  open(prefill = '') {
    if (this.isOpen) return;
    this.isOpen = true;
    if (document.pointerLockElement) document.exitPointerLock();
    this.root.classList.add('open');
    this.field.value = prefill;
    this.historyIndex = -1;
    this.field.focus();
    this.wake();
    this.scrollToEnd();
    this.refreshHint();
  }

  close(returnToGame: boolean) {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.root.classList.remove('open');
    this.field.blur();
    this.wake();
    this.refreshHint();
    if (returnToGame) this.lock();
  }

  private submit() {
    const text = this.field.value.trim();
    this.field.value = '';
    if (!text) {
      this.close(true);
      return;
    }
    this.history.push(text);
    if (text.startsWith('/')) {
      const [name, ...rest] = text.slice(1).split(/\s+/);
      if (!this.options.onCommand(name.toLowerCase(), rest.join(' '))) {
        this.note(`Unknown command /${name}. Try /help.`);
      }
      // Stay open: commands answer in the log, and are often followed by another.
      this.field.focus();
      return;
    }
    this.add('entry user', text);
    this.options.onMessage(text);
    // Back into the world right away, to watch the answer take shape.
    this.close(true);
  }

  /**
   * Something the player said aloud rather than typed. A few spoken phrases
   * are commands ("stop", "save world as …"); everything else goes to the AI.
   */
  say(text: string) {
    const spoken = text.trim();
    if (!spoken) return;
    const plain = spoken.toLowerCase().replace(/[.!?,]+$/g, '').trim();
    const named = (pattern: RegExp) => pattern.exec(spoken.replace(/[.!?]+$/g, ''))?.[1]?.trim();
    const save = named(/^save (?:the |this )?world as (.+)$/i);
    const load = named(/^load (?:the )?world (.+)$/i);
    this.add('entry user', spoken);
    if (plain === 'stop' || plain === 'cancel' || plain === 'stop building') this.options.onCommand('stop', '');
    else if (plain === 'new conversation' || plain === 'start a new conversation') this.options.onCommand('new', '');
    else if (save) this.options.onCommand('save', save);
    else if (load) this.options.onCommand('load', load);
    else if (/^(?:quick ?)?save(?: (?:the |my )?(?:game|world|progress))?$/.test(plain)) this.options.onCommand('save', '');
    else this.options.onMessage(spoken);
  }

  /** Capture the mouse and hand control back to the player. */
  lock() {
    try {
      // Returns a promise in current browsers; older ones return nothing.
      const result = this.options.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      result?.catch?.(() => this.refreshHint());
    } catch {
      this.refreshHint();
    }
  }

  // --- Presentation -------------------------------------------------------

  private add(className: string, text: string): HTMLElement {
    const node = el('div', className, text);
    this.log.insertBefore(node, this.pendingDot.parentElement === this.log ? this.pendingDot : null);
    while (this.log.children.length > MAX_ENTRIES) this.log.firstElementChild!.remove();
    this.wake();
    this.scrollToEnd();
    return node;
  }

  /** Three dots while the AI is working but nothing visible is streaming yet. */
  private refreshPending() {
    const streaming = this.currentText !== null || [...this.activities.values()].some((a) => !a.quiet);
    if (this.busy && !streaming) this.log.append(this.pendingDot);
    else this.pendingDot.remove();
  }

  /** Show the log now, and let it fade once things have been quiet for a while. */
  private wake() {
    this.root.classList.add('awake');
    clearTimeout(this.lingerTimer);
    if (this.busy || this.isOpen) return;
    this.lingerTimer = setTimeout(() => this.root.classList.remove('awake'), LINGER_MS);
  }

  private scrollToEnd() {
    this.log.scrollTop = this.log.scrollHeight;
  }

  private refreshHint() {
    const locked = document.pointerLockElement === this.options.canvas;
    let text = '';
    if (this.suspended) text = '';
    else if (this.isOpen) text = 'enter to send · esc to return';
    else if (!locked) text = this.everLocked ? 'click to return' : 'click to step in';
    else if (this.log.children.length === 0) text = 'press T and ask for anything';
    this.hint.textContent = text;
    this.hint.classList.toggle('visible', text !== '');
  }
}
