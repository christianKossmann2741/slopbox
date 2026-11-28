import './ui/style.css';
import { Agent } from './ai/agent';
import * as api from './api';
import { Engine } from './engine/engine';
import type { ModuleRecord } from './engine/modules';
import { SaveGame } from './engine/savegame';
import { ChatView } from './ui/chat';
import { Menu } from './ui/menu';
import { VrSession } from './vr/session';

const STORE_EVERY_MS = 20_000;

const HELP = [
  'T or Enter opens chat. Esc returns to the world.',
  '/save name keeps this world and the game in it; /load name brings one back; /saves lists them.',
  '/restore goes back to this world\'s last save. /restart starts its game over from the beginning.',
  '/worlds and /settings open the menu (also the buttons at the top right).',
  '/new starts a fresh conversation (the world stays). /stop interrupts the AI.',
  '/clear empties the world.',
];

/**
 * Fetch the settings, which is also the first thing that tells a device on the
 * network it has to be paired. If so, ask for the code and try again.
 */
async function connect(): Promise<api.SettingsState> {
  for (;;) {
    try {
      return await api.loadSettings();
    } catch (err) {
      if (!(err instanceof api.PairingNeeded)) throw err;
      await askToPair();
    }
  }
}

function askToPair(): Promise<void> {
  return new Promise((resolve) => {
    const field = document.createElement('input');
    field.className = 'field';
    field.inputMode = 'numeric';
    field.autocomplete = 'one-time-code';
    field.maxLength = 6;
    field.placeholder = '6-digit code';
    field.setAttribute('aria-label', 'Pairing code');
    const button = document.createElement('button');
    button.className = 'btn primary';
    button.type = 'submit';
    button.textContent = 'Pair';
    const problem = document.createElement('p');
    problem.className = 'caption error';
    const form = document.createElement('form');
    form.className = 'pair';
    const title = document.createElement('h1');
    title.textContent = 'Pair this device';
    const text = document.createElement('p');
    text.textContent =
      'Type the pairing code shown in the terminal on the computer that is running the game. It keeps anyone else on your network from using your AI account.';
    const row = document.createElement('div');
    row.className = 'row';
    row.append(field, button);
    form.append(title, text, row, problem);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      button.disabled = true;
      api.pair(field.value.trim()).then(
        () => {
          form.remove();
          resolve();
        },
        (err: Error) => {
          problem.textContent = err.message;
          button.disabled = false;
          field.select();
        },
      );
    });
    document.body.append(form);
    field.focus();
  });
}

async function boot() {
  const canvas = document.getElementById('game') as HTMLCanvasElement;
  const uiRoot = document.getElementById('module-ui') as HTMLElement;

  const engine = await Engine.create(canvas, uiRoot);
  let config = await connect();
  engine.applyComfort(config.settings);
  /** The save this world belongs to, if any. Kept current by save, load and clear. */
  let worldName: string | null = null;
  /** The command that has asked "are you sure?" and is waiting to be typed again. */
  let armedCommand: string | null = null;

  // The saved game: what modules asked to keep, where the player stands.
  const game = new SaveGame(engine);
  /** The mark of the stored game this page last read or wrote. */
  let gameRev: string | null = null;
  /** Set once the world is up; until then there is nothing worth storing. */
  let gameReady = false;
  /** The world moved on somewhere else, so this page no longer stores over it. */
  let gameStale = false;
  /** True once the player has been in the world since the game was last stored. */
  let played = false;
  function storeIfPlayed() {
    if (!played || !gameReady) return;
    played = false;
    void game.store();
  }

  game.persist = async (progress) => {
    if (!gameReady || gameStale) return;
    try {
      gameRev = await api.saveState(progress, gameRev);
    } catch (err) {
      if (!(err instanceof api.StaleGame)) throw err;
      gameStale = true;
      chat.note(
        'This world has been played somewhere else since this page loaded it, so the game here is no longer being saved. ' +
          'Reload the page to carry on from the newer one.',
        'error',
      );
    }
  };

  const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));

  /** Run saved modules in order, reporting any that no longer start. */
  async function loadModules(records: ModuleRecord[]) {
    for (const record of records) {
      const result = await engine.modules.load(record);
      if (!result.ok) {
        chat.note(`Saved module "${record.id}" failed to load: ${result.error}`, 'error');
        agent.addNotice(
          `saved module "${record.id}" (${record.summary}) failed to load and is not running: ${result.error}. ` +
            'Its saved source can be replaced with set_module.',
        );
      }
    }
  }

  /** Leave the current world: stop the AI, forget the conversation, unload everything. */
  function emptyWorld() {
    agent.reset();
    engine.modules.unloadAll();
    engine.player.spawn.set(0, 0, 0);
    engine.player.teleport(0, 0, 0);
    engine.player.yaw = 0;
    engine.player.pitch = 0;
  }

  const worlds = {
    /** Keep the world under a name: what was built, and the game being played in it. */
    async save(name: string) {
      const progress = game.progress();
      const saved = await api.saveWorldAs(name, engine.screenshot(), progress.current!.player, progress);
      worldName = saved.name;
      // Saving by name is the player's own decision about what this world is now.
      gameRev = saved.rev;
      gameStale = false;
      return saved;
    },
    load(save: api.SaveInfo) {
      return game.transition(async () => {
        emptyWorld();
        const loaded = await api.loadSave(save.slug);
        worldName = loaded.name;
        gameRev = loaded.state?.rev ?? null;
        gameStale = false;
        await game.open(loaded.state, () => loadModules(loaded.modules));
        // A save from before games were kept still knows where the player stood.
        if (!loaded.state?.current && loaded.player) {
          engine.player.teleport(...loaded.player.position);
          engine.player.yaw = loaded.player.yaw;
          engine.player.pitch = loaded.player.pitch;
        }
      });
    },
    clear() {
      return game.transition(async () => {
        emptyWorld();
        game.forget();
        worldName = null;
        await api.clearWorld();
        gameRev = null;
        gameStale = false;
      });
    },
    /** Back to this world's last save, if it has one. */
    async restore() {
      const save = worldName ? await worlds.find(worldName) : null;
      if (!save) return false;
      await worlds.load(save);
      return true;
    },
    /** The game starts over: everything built stays, everything that happened is forgotten. */
    restart: () => game.startOver(),
    /** Find a save by what the player typed: its name, or the start of it. */
    async find(text: string) {
      const saves = await api.listSaves();
      const wanted = text.trim().toLowerCase();
      return (
        saves.find((s) => s.name.toLowerCase() === wanted || s.slug === wanted) ??
        saves.find((s) => s.name.toLowerCase().startsWith(wanted)) ??
        null
      );
    },
  };

  const chat = new ChatView({
    canvas,
    onMessage: (text) => void agent.send(text),
    onControlChange: (inControl) => {
      engine.input.setActive(inControl);
      // Stepping out of the world (to type, to the menu, to another window) is a good moment to store the game.
      if (inControl) played = true;
      else storeIfPlayed();
    },
    onCommand: (name, arg) => {
      const armed = armedCommand === name;
      armedCommand = null;
      const report = (task: Promise<string>) =>
        void task.then(
          (text) => chat.note(text),
          (err) => chat.note(describe(err), 'error'),
        );
      switch (name) {
        case 'help':
          for (const line of HELP) chat.note(line);
          return true;
        case 'new':
          agent.reset();
          chat.note('New conversation. The world is unchanged.');
          return true;
        case 'stop':
          if (agent.busy) agent.stop();
          else chat.note('Nothing is running.');
          return true;
        case 'save': {
          const target = arg.trim() || worldName;
          if (!target) chat.note('Give it a name: /save tron arena, or say "save world as tron arena".');
          else report(worlds.save(target).then((saved) => `Saved as "${saved.name}".`));
          return true;
        }
        case 'load':
          if (!arg.trim()) {
            menu.open('worlds');
            return true;
          }
          report(
            worlds.find(arg).then(async (save) => {
              if (!save) return `No save called "${arg.trim()}". /saves lists them.`;
              await worlds.load(save);
              return `Loaded "${save.name}".`;
            }),
          );
          return true;
        case 'saves':
          report(
            api.listSaves().then((saves) =>
              saves.length > 0 ? `Saved worlds: ${saves.map((s) => s.name).join(', ')}` : 'Nothing saved yet.',
            ),
          );
          return true;
        case 'worlds':
        case 'settings':
          menu.open(name);
          return true;
        case 'restore':
          if (!worldName) {
            chat.note('This world has not been saved yet, so there is nothing to go back to. /save name saves it.');
            return true;
          }
          if (!armed && arg !== 'confirm') {
            armedCommand = name;
            chat.note(`This puts the world back to how "${worldName}" was last saved, losing what happened and what was built since. /restore again to confirm.`);
            return true;
          }
          report(worlds.restore().then((found) => (found ? `Back to the last save of "${worldName}".` : `The save "${worldName}" is gone.`)));
          return true;
        case 'restart':
          if (!armed && arg !== 'confirm') {
            armedCommand = name;
            chat.note('This starts the game in this world over: what was built stays, what happened is forgotten. /restart again to confirm.');
            return true;
          }
          report(worlds.restart().then(() => 'Started over.'));
          return true;
        case 'clear':
          if (!armed && arg !== 'confirm') {
            armedCommand = name;
            chat.note('This empties the world you are in (saved worlds are kept). Type /clear again to confirm.');
            return true;
          }
          report(worlds.clear().then(() => 'The world is empty again.'));
          return true;
        default:
          return false;
      }
    },
  });

  game.runModules = loadModules;
  game.announce = (text, isError) => chat.note(text, isError ? 'error' : undefined);

  let inVr = () => false;
  const agent = new Agent(engine, chat, {
    settings: () => config.settings,
    models: () => config.models,
    inVr: () => inVr(),
  });

  const menu = new Menu({
    settings: () => config,
    async changeSettings(patch) {
      config = await api.updateSettings(patch);
      engine.applyComfort(config.settings);
    },
    probe: api.runProbe,
    claudeCodeAccount: api.claudeCodeAccount,
    async world() {
      const live = await api.loadWorld();
      return { name: live.name, slug: live.slug, dirty: live.dirty, modules: live.modules.length };
    },
    saves: api.listSaves,
    save: async (name) => void (await worlds.save(name)),
    load: (save) => worlds.load(save),
    remove: (save) => api.deleteSave(save.slug).then(() => undefined),
    newWorld: () => worlds.clear(),
    restart: () => worlds.restart(),
    onToggle(open, returnToGame) {
      chat.setSuspended(open);
      if (open && document.pointerLockElement) document.exitPointerLock();
      if (!open && returnToGame) chat.lock();
    },
  });

  engine.start();

  // VR: offered when the browser has a headset (in practice, when this page is opened in one).
  const vr = new VrSession(engine, {
    settings: () => config.settings,
    onSpeech: (text) => chat.say(text),
    onChange: (inVr) => {
      document.body.classList.toggle('in-vr', inVr);
      if (inVr) played = true;
      else storeIfPlayed();
    },
    chatLog: document.querySelector('.chat-log') as HTMLElement,
    moduleUi: uiRoot,
  });
  inVr = () => vr.presenting;
  void vr.detect().then((supported) => {
    if (!supported) return;
    const enter = document.createElement('button');
    enter.className = 'btn primary';
    enter.type = 'button';
    enter.textContent = 'Enter VR';
    enter.addEventListener('click', () => {
      vr.start().catch((err) => chat.note(`Could not enter VR: ${describe(err)}`, 'error'));
    });
    const help = document.createElement('p');
    help.textContent =
      'Left stick walks, right stick turns, A jumps. Hold the left trigger and speak to ask the AI for anything. ' +
      'The right hand aims: its trigger is the click.';
    const card = document.createElement('div');
    card.className = 'vr-card';
    card.append(enter, help);
    document.body.append(card);
  });

  // Handy in the browser console, and what automated checks drive.
  Object.assign(window, { game: { engine, agent, chat, menu, worlds, vr, saveGame: game } });

  try {
    const live = await api.loadWorld();
    worldName = live.name;
    gameRev = live.state?.rev ?? null;
    await game.open(live.state, () => loadModules(live.modules));
    // Only now: a world that failed to arrive must not be stored over the one on disk.
    gameReady = true;
  } catch (err) {
    chat.note(`Could not load the saved world: ${describe(err)}`, 'error');
  }

  // The game is stored as it is played: every so often, and whenever the page is left.
  setInterval(() => {
    if (engine.input.isActive || vr.presenting) played = true;
    if (!document.hidden) storeIfPlayed();
  }, STORE_EVERY_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) storeIfPlayed();
  });
  window.addEventListener('pagehide', storeIfPlayed);
}

boot().catch((err) => {
  console.error(err);
  const message = document.createElement('div');
  message.className = 'fatal';
  message.textContent = `The game could not start: ${err instanceof Error ? err.message : String(err)}`;
  document.body.append(message);
});
