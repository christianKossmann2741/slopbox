import type { ClaudeCodeAccount, ModelInfo, ProbeResult, SaveInfo, Settings, SettingsState } from '../api';
import { thumbnailUrl } from '../api';

export type MenuTab = 'worlds' | 'settings';

/** What the menu shows about the world being played. */
export interface LiveWorld {
  name: string | null;
  slug: string | null;
  dirty: boolean;
  modules: number;
}

/** Everything the menu needs done for it. The menu itself only draws and asks. */
export interface MenuHost {
  settings(): SettingsState;
  changeSettings(patch: Partial<Settings>): Promise<void>;
  probe(): Promise<ProbeResult>;
  claudeCodeAccount(): Promise<ClaudeCodeAccount>;
  world(): Promise<LiveWorld>;
  saves(): Promise<SaveInfo[]>;
  save(name: string): Promise<void>;
  load(save: SaveInfo): Promise<void>;
  remove(save: SaveInfo): Promise<void>;
  newWorld(): Promise<void>;
  /** Start the game in this world over, keeping what was built. */
  restart(): Promise<void>;
  /** Called when the menu opens or closes; `returnToGame` asks for the mouse to be captured again. */
  onToggle(open: boolean, returnToGame: boolean): void;
}

type Child = Node | string | null | false | undefined;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { class: className, ...rest } = props;
  if (className) node.className = className;
  Object.assign(node, rest);
  for (const child of children) if (child) node.append(child);
  return node;
}

/** Replace an element's children, skipping the empty slots conditionals leave behind. */
function fill(parent: HTMLElement, ...children: Child[]) {
  parent.replaceChildren(...children.filter((child): child is Node | string => Boolean(child)));
}

const EFFORT_NOTES: Record<Settings['effort'], string> = {
  low: 'Thinks least and answers soonest. Fine for simple objects.',
  medium: 'A balance of speed and care. The default.',
  high: 'Thinks longer before building. Better for tricky mechanics.',
  xhigh: 'Thinks a lot. Noticeably slower.',
  max: 'Thinks as long as it needs. The slowest setting.',
};

function price(model: ModelInfo, fast: boolean): string {
  const p = fast && model.fast ? model.fast : model;
  const dollars = (n: number) => `$${n < 1 ? n.toFixed(2) : n}`;
  return `${dollars(p.inputPrice)} in · ${dollars(p.outputPrice)} out per million tokens`;
}

function when(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const sameDay = date.toDateString() === new Date().toDateString();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return sameDay ? `today ${time}` : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const things = (n: number) => (n === 1 ? '1 thing' : `${n} things`);

/**
 * A button that asks before doing something that loses work: the first click
 * turns it into the question, the second click (within a few seconds) does it.
 */
function confirmButton(label: string, question: string | (() => string | null), action: () => void, className = 'btn') {
  const button = h('button', { class: className, type: 'button', textContent: label });
  let armed: ReturnType<typeof setTimeout> | undefined;
  const disarm = () => {
    clearTimeout(armed);
    armed = undefined;
    button.textContent = label;
    button.classList.remove('danger');
  };
  button.addEventListener('click', () => {
    const ask = typeof question === 'function' ? question() : question;
    if (armed === undefined && ask) {
      button.textContent = ask;
      button.classList.add('danger');
      armed = setTimeout(disarm, 4000);
      return;
    }
    disarm();
    action();
  });
  return button;
}

/**
 * The menu: saved worlds and settings. It is reached from two small buttons
 * that show whenever the mouse is free, and from /worlds and /settings in chat.
 */
export class Menu {
  private buttons = h('div', { class: 'menu-buttons' });
  private root = h('div', { class: 'menu' });
  private body = h('div', { class: 'menu-body' });
  private tabs = new Map<MenuTab, HTMLButtonElement>();
  private tab: MenuTab = 'worlds';
  private isOpen = false;
  /** Bumped on every render, so a slow answer for a view that is gone is ignored. */
  private version = 0;
  private probes: string[] = [];

  constructor(private host: MenuHost) {
    for (const [tab, label] of [
      ['worlds', 'Worlds'],
      ['settings', 'Settings'],
    ] as const) {
      const corner = h('button', { class: 'btn', type: 'button', textContent: label });
      corner.addEventListener('click', () => this.open(tab));
      this.buttons.append(corner);

      const header = h('button', { class: 'menu-tab', type: 'button', textContent: label });
      header.addEventListener('click', () => this.show(tab));
      this.tabs.set(tab, header);
    }

    const done = h('button', { class: 'btn primary', type: 'button', textContent: 'Back to the world' });
    done.addEventListener('click', () => this.close(true));
    const backdrop = h('div', { class: 'menu-backdrop' });
    backdrop.addEventListener('click', () => this.close(true));

    const panel = h(
      'section',
      { class: 'menu-panel' },
      h('header', { class: 'menu-head' }, h('nav', { class: 'menu-tabs' }, ...this.tabs.values()), done),
      this.body,
    );
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', 'Worlds and settings');
    this.root.append(backdrop, panel);
    this.root.hidden = true;
    document.body.append(this.buttons, this.root);

    this.root.addEventListener('keydown', (e) => {
      // Keys typed here belong to the menu, not to the chat shortcut or the game.
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close(true);
      }
    });
  }

  get opened() {
    return this.isOpen;
  }

  open(tab: MenuTab = this.tab) {
    if (!this.isOpen) {
      this.isOpen = true;
      this.root.hidden = false;
      document.body.classList.add('menu-open');
      this.host.onToggle(true, false);
    }
    this.show(tab);
  }

  close(returnToGame: boolean) {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.root.hidden = true;
    this.version++;
    document.body.classList.remove('menu-open');
    this.host.onToggle(false, returnToGame);
  }

  private show(tab: MenuTab) {
    this.tab = tab;
    for (const [name, button] of this.tabs) button.classList.toggle('current', name === tab);
    if (tab === 'worlds') void this.renderWorlds();
    else this.renderSettings();
    this.tabs.get(tab)!.focus();
  }

  // --- Worlds -------------------------------------------------------------

  private async renderWorlds(message?: { text: string; error?: boolean }) {
    const version = ++this.version;
    let world: LiveWorld;
    let saves: SaveInfo[];
    try {
      [world, saves] = await Promise.all([this.host.world(), this.host.saves()]);
    } catch (err) {
      if (version !== this.version) return;
      this.body.replaceChildren(h('p', { class: 'menu-status error', textContent: errorText(err) }));
      return;
    }
    if (version !== this.version) return;

    /** Run something, then redraw with what it changed (or with why it failed). */
    const act = (task: () => Promise<void>, done: string) => {
      this.body.classList.add('working');
      task().then(
        () => this.renderWorlds({ text: done }),
        (err) => this.renderWorlds({ text: errorText(err), error: true }),
      );
    };

    const name = h('input', { class: 'field', type: 'text', value: world.name ?? '', placeholder: 'Name this world', maxLength: 60 });
    name.setAttribute('aria-label', 'Name of this world');
    const typed = () => name.value.trim();
    const clash = () => {
      const match = saves.find((s) => s.name.toLowerCase() === typed().toLowerCase());
      return match && match.slug !== world.slug ? `Replace the save “${match.name}”?` : null;
    };
    const save = confirmButton(
      'Save',
      clash,
      () => {
        if (!typed()) {
          name.focus();
          return;
        }
        act(() => this.host.save(typed()), `Saved as “${typed()}”.`);
      },
      'btn primary',
    );
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save.click();
    });

    // A world that was never saved has nothing backing it, whatever its change flag says.
    const unsaved = world.modules > 0 && (world.dirty || !world.slug);
    const state =
      world.modules === 0
        ? 'The empty void. Nothing to save yet.'
        : `${things(world.modules)} · ${unsaved ? (world.slug ? 'changed since it was saved' : 'not saved yet') : 'saved'}`;
    const fresh = confirmButton(
      'New empty world',
      () => (unsaved ? 'Discard the unsaved changes?' : null),
      () => act(() => this.host.newWorld(), 'A new, empty world.'),
    );

    const restart = confirmButton('Start over', 'Forget what happened in this world?', () =>
      act(() => this.host.restart(), 'Started over: everything built is still here, the game in it is back at its beginning.'),
    );

    const list = h('div', { class: 'saves' });
    for (const item of saves) {
      const thumb = h('div', { class: 'save-thumb' });
      if (item.hasThumbnail) thumb.append(h('img', { src: thumbnailUrl(item), alt: '', loading: 'lazy' }));
      const load = confirmButton(
        'Load',
        () => (unsaved ? 'Lose the unsaved changes?' : world.modules > 0 && item.slug === world.slug ? 'Go back to this save?' : null),
        () => act(() => this.host.load(item), `Loaded “${item.name}”.`),
        'btn primary',
      );
      const remove = confirmButton('Delete', 'Delete for good?', () =>
        act(() => this.host.remove(item), `Deleted “${item.name}”.`),
      );
      list.append(
        h(
          'article',
          { class: `save${item.slug === world.slug ? ' current' : ''}` },
          thumb,
          h(
            'div',
            { class: 'save-text' },
            h('div', { class: 'save-name', textContent: item.name }),
            h('div', { class: 'save-meta', textContent: `${things(item.modules)} · ${when(item.savedAt)}` }),
          ),
          h('div', { class: 'save-actions' }, load, remove),
        ),
      );
    }

    this.body.classList.remove('working');
    fill(
      this.body,
      h('h2', { textContent: 'This world' }),
      h('div', { class: 'row' }, name, save),
      h('p', { class: 'caption', textContent: state }),
      message ? h('p', { class: `menu-status${message.error ? ' error' : ''}`, textContent: message.text }) : null,
      h('div', { class: 'row' }, fresh, world.modules > 0 ? restart : null),
      h('h2', { textContent: 'Saved worlds' }),
      saves.length > 0
        ? list
        : h('p', {
            class: 'caption',
            textContent: 'Nothing saved yet. Build something, give it a name above and save it; it will wait here.',
          }),
      h('p', {
        class: 'caption',
        textContent:
          'A save keeps everything the AI built and the game as it stands: where you are, and whatever the world keeps track of (money, what you unlocked, what you built). ' +
          'Loading one replaces the world you are in and starts a fresh conversation.',
      }),
    );
  }

  // --- Settings -----------------------------------------------------------

  private renderSettings() {
    this.version++;
    const { models, key } = this.host.settings();
    const current = () => this.host.settings().settings;
    /** Functions that bring each control in line with the current settings. */
    const syncs: (() => void)[] = [];
    const status = h('p', { class: 'menu-status' });
    const change = (patch: Partial<Settings>) => {
      this.host.changeSettings(patch).then(
        () => {
          status.textContent = '';
          for (const sync of syncs) sync();
        },
        (err) => {
          status.textContent = `Could not save that: ${errorText(err)}`;
          status.classList.add('error');
          for (const sync of syncs) sync();
        },
      );
    };

    // Where the AI runs
    const onApi = () => current().backend === 'api';
    const { profiles } = this.host.settings().claudeCode;
    const apiRadio = h('input', { type: 'radio', name: 'backend' });
    apiRadio.addEventListener('change', () => change({ backend: 'api' }));
    const codeRadio = h('input', { type: 'radio', name: 'backend' });
    codeRadio.addEventListener('change', () => change({ backend: 'claude-code' }));
    const account = h('span', { class: 'choice-note' });
    const profile = h('select', { class: 'field' });
    profile.setAttribute('aria-label', 'Claude Code profile');
    for (const item of profiles) profile.append(h('option', { value: item.dir, textContent: item.label }));
    profile.addEventListener('change', () => change({ claudeConfigDir: profile.value }));
    const profileRow = h('span', { class: 'row' }, h('span', { textContent: 'Signed-in profile' }), profile);
    /** The backend and profile the sign-in line currently describes. */
    let checked = '';
    const checkAccount = () => {
      const settings = current();
      const want = `${settings.backend}|${settings.claudeConfigDir}`;
      if (checked === want) return;
      checked = want;
      account.classList.remove('error');
      account.textContent = settings.backend === 'claude-code' ? 'Checking the Claude Code sign-in…' : '';
      if (settings.backend !== 'claude-code') return;
      const version = this.version;
      this.host
        .claudeCodeAccount()
        .then(describeAccount, (err) => ({ text: errorText(err), error: true }))
        .then(({ text, error }) => {
          if (version !== this.version || checked !== want) return;
          account.textContent = text;
          account.classList.toggle('error', error);
        });
    };
    syncs.push(() => {
      apiRadio.checked = onApi();
      codeRadio.checked = !onApi();
      profile.value = profiles.some((p) => p.dir === current().claudeConfigDir) ? current().claudeConfigDir : '';
      profileRow.hidden = onApi() || profiles.length < 2;
      checkAccount();
    });
    const keyNote = h('span', {
      class: `choice-note${key.found ? '' : ' error'}`,
      textContent: key.found
        ? `Key found in ${key.variable}.`
        : `No key found. Export ${key.variable} in your shell profile, then restart the game.`,
    });
    const backendList = h(
      'div',
      { class: 'choices' },
      h(
        'label',
        { class: 'choice' },
        apiRadio,
        h(
          'span',
          { class: 'choice-text' },
          h('span', { class: 'choice-name', textContent: 'Anthropic API key' }),
          h('span', { textContent: 'Each request is paid for from your API credit. Everything below is available.' }),
          keyNote,
        ),
      ),
      h(
        'label',
        { class: 'choice' },
        codeRadio,
        h(
          'span',
          { class: 'choice-text' },
          h('span', { class: 'choice-name', textContent: 'Claude Code, on your Claude plan' }),
          h('span', {
            textContent:
              'Runs through Claude Code on this computer, so requests count against your plan instead of costing API credit. No fast mode and no parallel building.',
          }),
          account,
          profileRow,
        ),
      ),
    );

    // Model
    const modelList = h('div', { class: 'choices' });
    const known = (id: string) => models.some((m) => m.id === id);
    for (const model of models) {
      const radio = h('input', { type: 'radio', name: 'model' });
      radio.addEventListener('change', () => change({ model: model.id }));
      const cost = h('span', { class: 'choice-note' });
      syncs.push(() => {
        radio.checked = current().model === model.id;
        cost.textContent = onApi() ? price(model, current().fast) : 'counts against your Claude plan';
      });
      modelList.append(
        h(
          'label',
          { class: 'choice' },
          radio,
          h('span', { class: 'choice-text' }, h('span', { class: 'choice-name', textContent: model.name }), h('span', { textContent: model.blurb }), cost),
        ),
      );
    }
    const otherRadio = h('input', { type: 'radio', name: 'model' });
    const otherId = h('input', { class: 'field', type: 'text', placeholder: 'model id', spellcheck: false });
    otherId.setAttribute('aria-label', 'Another model id');
    const useOther = () => {
      if (otherId.value.trim()) change({ model: otherId.value.trim() });
      else otherId.focus();
    };
    otherRadio.addEventListener('change', useOther);
    otherId.addEventListener('change', useOther);
    syncs.push(() => {
      const custom = !known(current().model);
      otherRadio.checked = custom;
      if (custom && document.activeElement !== otherId) otherId.value = current().model;
    });
    modelList.append(
      h(
        'label',
        { class: 'choice' },
        otherRadio,
        h('span', { class: 'choice-text' }, h('span', { class: 'choice-name', textContent: 'Another model' }), otherId),
      ),
    );

    // Effort
    const efforts = h('div', { class: 'segments' });
    efforts.setAttribute('role', 'radiogroup');
    efforts.setAttribute('aria-label', 'How hard the AI thinks');
    const effortNote = h('p', { class: 'caption' });
    for (const effort of Object.keys(EFFORT_NOTES) as Settings['effort'][]) {
      const button = h('button', { type: 'button', class: 'segment', textContent: effort });
      button.setAttribute('role', 'radio');
      button.addEventListener('click', () => change({ effort }));
      syncs.push(() => {
        const on = current().effort === effort;
        button.classList.toggle('current', on);
        button.setAttribute('aria-checked', String(on));
        if (on) effortNote.textContent = EFFORT_NOTES[effort];
      });
      efforts.append(button);
    }

    const toggle = (
      key: 'fast' | 'parallel' | 'selfCheck' | 'showTimings' | 'vrShadows',
      title: string,
      note: () => string,
      enabled = () => true,
    ) => {
      const box = h('input', { type: 'checkbox' });
      box.addEventListener('change', () => change({ [key]: box.checked }));
      const caption = h('span', { textContent: '' });
      const label = h('label', { class: 'choice' }, box, h('span', { class: 'choice-text' }, h('span', { class: 'choice-name', textContent: title }), caption));
      syncs.push(() => {
        const usable = enabled();
        box.disabled = !usable;
        box.checked = usable && current()[key];
        label.classList.toggle('disabled', !usable);
        caption.textContent = note();
      });
      return label;
    };

    const hasFast = () => onApi() && Boolean(models.find((m) => m.id === current().model)?.fast);
    const needsKey = 'Only with the API key, not through Claude Code.';
    const fast = toggle(
      'fast',
      'Fast mode',
      () =>
        !onApi()
          ? needsKey
          : hasFast()
            ? 'The same model writing up to two and a half times faster, at twice the price.'
            : 'Not offered for this model. Claude Opus 5.5 and Claude Fable 5.2 have it.',
      hasFast,
    );

    const builder = h('select', { class: 'field' });
    builder.setAttribute('aria-label', 'Model that writes the parts');
    builder.append(h('option', { value: '', textContent: 'the same model' }));
    for (const model of models) builder.append(h('option', { value: model.id, textContent: model.name }));
    builder.addEventListener('change', () => change({ builderModel: builder.value }));
    const builderRow = h('div', { class: 'row indent' }, h('span', { class: 'caption', textContent: 'Parts are written by' }), builder);
    syncs.push(() => {
      builder.value = known(current().builderModel) ? current().builderModel : '';
      const usable = current().parallel && onApi();
      builder.disabled = !usable;
      builderRow.classList.toggle('disabled', !usable);
    });

    // Speed test
    const probeButton = h('button', { class: 'btn', type: 'button', textContent: 'Run speed test' });
    const probeLog = h('div', { class: 'probe-log' });
    const drawProbes = () => probeLog.replaceChildren(...this.probes.map((line) => h('div', { textContent: line })));
    drawProbes();
    probeButton.addEventListener('click', () => {
      const settings = current();
      const label = `${models.find((m) => m.id === settings.model)?.name ?? settings.model} · ${settings.effort}`;
      probeButton.disabled = true;
      probeButton.textContent = 'Testing…';
      this.host
        .probe()
        .then(
          (r) =>
            `${label}${r.fast ? ' · fast' : ''}: started writing after ${seconds(r.firstTextMs ?? r.firstTokenMs)}, ` +
            `${r.tokensPerSecond ?? '?'} tokens a second, ${seconds(r.totalMs)} in all`,
          (err) => `${label}: ${errorText(err)}`,
        )
        .then((line) => {
          this.probes = [line, ...this.probes].slice(0, 6);
          drawProbes();
          probeButton.disabled = false;
          probeButton.textContent = 'Run speed test';
        });
    });

    // Controls
    const slider = (
      key: 'mouseSensitivity' | 'fov' | 'vrTurnSpeed' | 'vrRenderScale',
      min: number,
      max: number,
      step: number,
      show: (v: number) => string,
    ) => {
      const input = h('input', { type: 'range', min: String(min), max: String(max), step: String(step) });
      const value = h('span', { class: 'slider-value' });
      input.addEventListener('input', () => (value.textContent = show(Number(input.value))));
      input.addEventListener('change', () => change({ [key]: Number(input.value) }));
      syncs.push(() => {
        input.value = String(current()[key]);
        value.textContent = show(current()[key]);
      });
      return { input, value };
    };
    const sensitivity = slider('mouseSensitivity', 0.2, 3, 0.1, (v) => `×${v.toFixed(1)}`);
    sensitivity.input.setAttribute('aria-label', 'Mouse sensitivity');
    const fov = slider('fov', 50, 110, 1, (v) => `${Math.round(v)}°`);
    fov.input.setAttribute('aria-label', 'Field of view');
    const turn = slider('vrTurnSpeed', 30, 240, 10, (v) => `${Math.round(v)}°/s`);
    turn.input.setAttribute('aria-label', 'Turning speed in VR');
    const sharpness = slider('vrRenderScale', 0.5, 1.5, 0.05, (v) => `${Math.round(v * 100)}%`);
    sharpness.input.setAttribute('aria-label', 'Sharpness in VR');

    this.body.classList.remove('working');
    const probeNote = h('span', { class: 'caption' });
    syncs.push(() => {
      probeNote.textContent = onApi()
        ? 'A short fixed request with the settings above. It uses a cent or two of API credit.'
        : 'A short fixed request with the settings above. It uses a little of your plan.';
    });

    this.body.replaceChildren(
      h('h2', { textContent: 'Where the AI runs' }),
      backendList,
      h('h2', { textContent: 'Which AI builds the world' }),
      modelList,
      h('h2', { textContent: 'How hard it thinks' }),
      efforts,
      effortNote,
      h('h2', { textContent: 'Ways to make it quicker' }),
      h(
        'div',
        { class: 'choices' },
        fast,
        toggle(
          'parallel',
          'Build big scenes in parallel',
          () =>
            onApi()
              ? 'A scene with several large parts is handed to builders that all write at once: far more detail in the same wait. Those scenes cost roughly three times as much.'
              : needsKey,
          onApi,
        ),
        builderRow,
        toggle('selfCheck', 'Let the AI look at its work', () => 'It may take a screenshot to check an ambitious build. More careful, and a little slower when it does.'),
      ),
      h('h2', { textContent: 'Measure it' }),
      h(
        'div',
        { class: 'choices' },
        toggle('showTimings', 'Show the timing of each request', () => 'A small line in chat: time to the first thing, total time, and roughly what it cost.'),
      ),
      h('div', { class: 'row' }, probeButton, probeNote),
      probeLog,
      h('h2', { textContent: 'Controls' }),
      h('label', { class: 'slider' }, h('span', { textContent: 'Mouse sensitivity' }), sensitivity.input, sensitivity.value),
      h('label', { class: 'slider' }, h('span', { textContent: 'Field of view' }), fov.input, fov.value),
      h('h2', { textContent: 'In a VR headset' }),
      h('label', { class: 'slider' }, h('span', { textContent: 'Turning speed' }), turn.input, turn.value),
      h('label', { class: 'slider' }, h('span', { textContent: 'Sharpness' }), sharpness.input, sharpness.value),
      h(
        'div',
        { class: 'choices' },
        toggle('vrShadows', 'Sun shadows', () => 'Turn off if a world stutters in the headset: shadows are among the costliest things it draws.'),
      ),
      h('p', {
        class: 'caption',
        textContent:
          'Lower sharpness is faster and blurrier; it applies the next time you enter VR. Start the game with "npm run vr" to play from a headset.',
      }),
      status,
      h('p', { class: 'caption', textContent: 'Changes apply from your next message. They are kept in void.settings.json.' }),
    );
    for (const sync of syncs) sync();
  }
}

/** The sign-in line under the Claude Code choice. */
function describeAccount(account: ClaudeCodeAccount): { text: string; error: boolean } {
  if (!account.ok) return { text: account.error ?? 'Claude Code is not available.', error: true };
  if (account.apiKey) {
    return { text: 'Claude Code is using an API key in this profile, not a plan sign-in. Requests will be billed to that key.', error: true };
  }
  const who = account.email ? ` as ${account.email}` : '';
  return { text: `Signed in${who}${account.plan ? ` · ${account.plan}` : ''}.`, error: false };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
