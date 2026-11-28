<img src="assets/icon.svg" width="64" height="64" alt="">

# slopbox

**A first-person sandbox that starts as an empty white void. Tell the AI what
you want and it writes it into the running game:** objects, mechanics, weather,
vehicles, weapons, whole places and the rules of a game to play in them. On a
screen or in a VR headset, by typing or by talking.

Status: **Beta 0.1**. It works and it is rough; see
[Status and known limits](#status-and-known-limits).

| | |
|---|---|
| ![A campfire and two logs in an empty white void, with the chat in the corner](docs/campfire.png) | ![The same campfire in a pine forest at dusk, with fireflies](docs/forest.png) |
| "make a campfire with a couple of logs to sit on" | A few requests later: a pine clearing at dusk, fireflies, a jetpack |

## Contents

- [What you need](#what-you-need)
- [Quick start](#quick-start)
- [Things to ask for](#things-to-ask-for)
- [Controls](#controls)
- [Playing in VR](#playing-in-vr)
- [Saving worlds and games](#saving-worlds-and-games)
- [Settings](#settings)
- [What it costs](#what-it-costs)
- [How it works](#how-it-works)
- [What the AI can use](#what-the-ai-can-use)
- [Safety](#safety)
- [Status and known limits](#status-and-known-limits)
- [Project layout](#project-layout)

## What you need

- **Node.js 22** or newer.
- **A desktop browser with WebGL 2**, such as Chrome.
- **A way to run Claude**, either of:
  - an [Anthropic API key](https://console.anthropic.com/), paid per request, or
  - [Claude Code](https://code.claude.com/) signed in on the same computer,
    which uses your Claude plan instead
    ([details](#running-on-a-claude-plan)).
- For VR only: a headset with a WebXR browser (built for a Meta Quest 2) on the
  same Wi-Fi, plus `openssl`, and [whisper.cpp](https://github.com/ggml-org/whisper.cpp)
  for voice.

It has been developed and run on macOS only. The desktop game should work
elsewhere; the VR scripts assume a Unix shell and Homebrew.

## Quick start

```bash
git clone https://github.com/christianKossmann2741/slopbox.git
cd slopbox
npm install
export ANTHROPIC_API_KEY=sk-ant-...   # or put it in your shell profile
npm run dev
```

The game opens in your browser at `http://localhost:5173`. Click to step in,
press `T`, and ask for something.

**Where the key is read from.** The game looks for `ANTHROPIC_SECOND_API_KEY`
first and `ANTHROPIC_API_KEY` second. The first name is there so you can give
the game a key of its own, separate from the one your other tools use. It
checks the environment the game was started from and a `.env.local` file next
to `package.json`, and if neither has a key it asks your login shell, so an
`export` in `~/.zshrc` works however the game is launched. The key stays in the
local server; the browser never sees it.

No key? Start the game anyway, open **Settings** and choose **Claude Code** as
where the AI runs.

## Things to ask for

Anything you can describe. Requests build on each other, and you can ask for
changes to what is already there.

- "make a campfire with a couple of logs to sit on"
- "put it in a pine forest at dusk, with fireflies"
- "give me a jetpack"
- "add a car I can drive" / "a rowing boat on a lake"
- "give me a gun and some targets that fall over"
- "a shop that sells upgrades for the gold I mine, and save my progress"
- "make it rain, with thunder every now and then"
- "the door is too small, and it should creak"
- "add a save point by the fire, and send me back to it when I die"

The AI answers in a line or two and the thing appears while it is still
writing. If what it wrote breaks, it gets the error and fixes it.

## Controls

| | |
|---|---|
| Click | step into the world (captures the mouse) |
| `W` `A` `S` `D`, mouse | move, look |
| `Shift`, `Space` | sprint, jump |
| `T` or `Enter` | talk to the AI |
| `Esc` | leave chat / release the mouse |
| Left click | use what you hold |
| `X` | switch to the next thing you carry, then an empty hand |
| `E` | operate or pick up what you look at |

`Esc` frees the mouse, which brings up two buttons at the top right: **Worlds**
and **Settings**.

Chat commands:

| | |
|---|---|
| `/save name` | keep this world and the game in it |
| `/load name`, `/saves` | bring a saved world back; list them |
| `/restore` | go back to this world's last save |
| `/restart` | keep what was built, start its game from the beginning |
| `/new` | start a fresh conversation (the world stays) |
| `/stop` | interrupt the AI |
| `/clear` | empty the world |
| `/worlds`, `/settings` | open the menu |
| `/help` | list these |

## Playing in VR

The game runs in a VR headset's own browser through WebXR; it has been built
for a Meta Quest 2. The headset draws the world, and the computer keeps doing
the rest: the AI, saves, settings and understanding your voice.

One-time setup, for voice (installs whisper.cpp with Homebrew and downloads a
550 MB speech model into `tools/whisper/`):

```bash
npm run vr:setup
```

Then, each time:

```bash
npm run vr
```

The terminal prints an address such as `https://192.168.1.20:5443` and a
six-digit pairing code.

1. Put the headset on the same Wi-Fi and open that address in its browser.
2. Accept the certificate warning once (Advanced, then Proceed). The
   certificate is one your computer made for itself; a browser only allows VR
   and the microphone on a secure page.
3. Type the pairing code. It keeps anyone else on your network from spending
   your AI account, and the headset stays paired afterwards.
4. Press **Enter VR** and allow the microphone when asked.

| In VR | |
|---|---|
| Left stick | walk (press it to sprint) |
| Right stick | turn; up and down flies when flying, otherwise it is the mouse wheel |
| Hold left trigger | talk to the AI; let go when you have finished speaking |
| Right hand | aims, with a beam; right trigger is the click |
| A | jump |
| X | switch between the things you carry in your right hand, then an empty hand |
| Either grip | pick up what the hand touches or points at |
| B, Y, grips, right stick press | the keys `E`, `R`, `Q` (left grip), right mouse button (right grip), `G` |

- **Things to hold.** Ask for something to hold ("give me a gun") and it
  appears in your right hand, lined up with the beam, with the right trigger as
  its use button. Things that are operated stay in your hand after one squeeze
  of the grip; things that are thrown are held only while you squeeze, and fly
  when you let go. These are defaults the AI follows: describe another way of
  handling something and it builds that instead.
- **Things in the world** are operated by pointing the beam at them and
  pressing B (the beam turns green and a hint names the button), or by touching
  them with a hand. Your hands are solid: they push loose objects and set off
  pressure plates. Vehicles are driven with the left stick and the right
  trigger.
- **One world, both ways.** Everything the AI builds is made to work in VR and
  on the desktop, so a world saved in one plays in the other; hints show the
  right button for how you are playing.
- **Reading.** The chat is on a small panel above your left hand, and the
  newest line also appears as a caption in front of you. HUDs and messages that
  the AI's creations put on screen float on a see-through sheet in view.
- **Spoken commands.** Saying exactly "stop", "new conversation", "save game",
  "save world as *name*" or "load world *name*" does that; anything else you
  say goes to the AI. Speech is understood in English.
- **Performance.** A standalone headset is far weaker than a computer. If a
  world stutters, turn off **Sun shadows** or lower **Sharpness** under *In a
  VR headset* in Settings (open the desktop page for that; the menu is not in
  VR yet).

To debug on the headset, turn on developer mode, connect it by USB and run
`adb reverse tcp:5173 tcp:5173`; the headset can then open
`http://localhost:5173` with no certificate or pairing, and
`chrome://inspect` on the computer shows its console.

## Saving worlds and games

The world you are in is written to `worlds/default/` on every change, so it is
still there when you reload. To keep one for later, open **Worlds**, name it and
save: a copy goes to `saves/<name>/` with a screenshot. Loading a save replaces
the world you are in with that copy and starts a fresh conversation; the save
itself only changes when you save over it.

A save holds two things: what the AI built, and the **game** as it stands.
The game is where you are, the time, and whatever the world keeps track of:
money, what you unlocked, what you placed, where things have got to. It is
stored in `state.json` next to the modules, a few times a minute while you play
and whenever you leave the page, so reloading (or putting the headset on) picks
up where you left off.

What a world keeps track of is up to the AI, which decides when something is
progress worth keeping; scenery and toys keep nothing. You can always tell it:
"make this world save my progress", "add a save point", "quick save on Y and
quick load on B", "send me back to the last checkpoint when I die".

- `/save` (or saying "save game") saves the world you are in under its name.
- `/restore` goes back to that last save. `/restart`, or **Start over** in the
  menu, keeps everything built and starts the game in it from the beginning.
- If the same world is open in two places (the computer and the headset), the
  one that was loaded first stops storing once the other has played on, and
  says so, rather than overwriting the newer game. Reload it to carry on.

A saved world is a folder of plain files, so it can be copied to another
computer by copying `saves/<name>/`. Read [Safety](#safety) before loading one
you did not make.

## Settings

The **Settings** page changes these while the game runs and keeps them in
`void.settings.json`:

- **Where the AI runs**: your Anthropic API key (the default, paid per request)
  or Claude Code on this computer, which uses its own sign-in and so counts
  against your Claude plan instead.
- **Which AI builds the world**: Claude Opus 5.5 (default), Sonnet 5.5,
  Haiku 5.5, Fable 5.2, or any model id.
- **How hard it thinks** before it builds.
- **Fast mode**: the same model writing roughly two and a half times faster at
  twice the price (Opus 5.5 and Fable 5.2).
- **Build big scenes in parallel**, and which model writes the parts.
- **Let the AI look at its work** with screenshots.
- **Timing line** after each request (time to the first thing, total, rough
  cost) and a **speed test** for the current model.
- Mouse sensitivity and field of view; turning speed, sharpness and sun
  shadows in a headset.

Environment variables only set the starting values:

| Variable | Default | |
|---|---|---|
| `ANTHROPIC_SECOND_API_KEY`, `ANTHROPIC_API_KEY` | | the API key; the first one found is used |
| `VOID_MODEL` | `claude-opus-5-5` | model the in-game AI runs on |
| `VOID_EFFORT` | `medium` | `low` is quicker, `high` is more careful |
| `VOID_FAST` | off | `1` turns on fast mode |
| `VOID_BACKEND` | `api` | `claude-code` starts on the Claude Code backend |
| `VOID_DATA_DIR` | project root | where `worlds/`, `saves/` and the settings file live |
| `VOID_NO_OPEN` | off | `1` stops the game opening a browser tab when it starts |
| `VOID_VR` | off | `1` turns on headset mode (what `npm run vr` sets) |
| `VOID_VR_PORT` | `5443` | port of the HTTPS address the headset opens |

### Running on a Claude plan

Choosing **Claude Code** in Settings runs the in-game AI through the
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), which
starts Claude Code on your machine with the sign-in it already has. Sign in
once with `claude` in a terminal; the settings page shows which account and
plan it found, and lets you pick another profile folder (`~/.claude-…`) if you
keep more than one.

- It is for your own use on your own machine. Anthropic does not allow offering
  a claude.ai sign-in inside a product for other people without their approval.
- Requests count against the plan's usage limits, so the timing line shows no
  dollar figure.
- Fast mode and parallel building are API-key features and are switched off
  here.
- Claude Code gets only the game's own tools: no files, no shell, no web, none
  of your Claude Code settings, and nothing is added to your Claude Code
  history. The API key variables are kept out of its environment so that it
  cannot bill the key by accident.
- Claude Code keeps the conversation in a running session, so restarting the
  game server ends the conversation (the world is unaffected).

## What it costs

With an API key you pay Anthropic for every request. As a rough guide from
single measurements on Claude Opus 5.5: about $0.10 for an ordinary object and
$0.30 to $0.40 for a big scene built in parallel. The timing line after each
request shows what that one cost. Cheaper models, lower effort and turning off
parallel building all bring it down; fast mode doubles it.

The wait is mostly the model writing code, at about four lines a second, which
is why the first part of a request appears before the rest is written.

## How it works

The AI never edits the game's source. It writes **modules**: small pieces of
JavaScript that run against a fixed in-game API called `ctx`. A module is
loaded the moment the AI finishes writing it, and everything it registered is
removed again when it is replaced or deleted, so the world can be reshaped
without reloading anything.

This is a whole module, as the AI would write it:

```js
// set_module id: "glow-orb"
const orb = new THREE.Mesh(
  new THREE.SphereGeometry(0.4, 32, 16),
  new THREE.MeshStandardMaterial({ color: 0xff7a1a, emissive: 0xff5500, emissiveIntensity: 1.5 })
);
orb.position.set(2, 1.4, -4);
ctx.root.add(orb);
orb.add(new THREE.PointLight(0xff7a1a, 8, 12));
ctx.onUpdate((dt, t) => { orb.position.y = 1.4 + Math.sin(t * 2) * 0.15; });
```

```
browser                                  local server (a Vite plugin)
───────                                  ────────────────────────────
engine: three.js + Rapier physics        POST /api/chat   → Claude, streamed
module runtime: load / hot-swap / unload                    (holds the API key)
agent loop: runs the AI's tool calls     /api/world       → worlds/default/*.js
            against the live game        /api/saves       → saves/<name>/
```

- The agent loop lives in the browser because that is where the tools act. The
  server only adds what the browser must not hold: the API key.
- The AI's tools: `set_module`, `edit_module`, `read_module`, `remove_module`,
  `build_parts` (hand the parts of a big scene to builders that write at the
  same time), `run_js` (inspect or poke the live game) and `look` (a screenshot
  through the player's eyes, so it can check its own work).
- Writing code is what the player waits for, so the loop is built around that:
  each module is loaded the moment its tool call has streamed in, while the AI
  is still writing the next one; a turn whose builds all succeeded ends there
  instead of asking the model again; and big scenes can be written by several
  requests in parallel.
- A world is plain files (one `.js` per module, a manifest, and `state.json`
  for the saved game) and is rebuilt from them on every load.
- If a module fails, the error and the offending line go back to the AI, which
  fixes it. A broken edit never replaces a working module.
- There is no fixed world size. The void floor is endless, and how far a world
  reaches is limited only by what the browser can draw.

## What the AI can use

Everything the AI is told, including the full description of `ctx`, is in
[`server/prompt.ts`](server/prompt.ts). In outline:

| | |
|---|---|
| `ctx.root`, `ctx.scene`, `ctx.camera`, `ctx.renderer` | the module's own group in the scene, and the shared three.js objects |
| `ctx.onUpdate`, `ctx.onDispose` | run every frame; clean up |
| `ctx.player` | position, velocity, speed, gravity, flying, teleport, taking over the controls or the camera, hands, haptics |
| `ctx.physics` | rigid bodies (fixed, dynamic, kinematic), triggers, contacts, raycasts, raw Rapier |
| `ctx.input` | keys, mouse, wheel; `move`, `turn` and `analog` for steering on either a keyboard or controllers; `label()` for the right button name |
| `ctx.interact` | make something operable: look and press `E`, or point or touch in VR |
| `ctx.hold`, `ctx.grabbable` | things carried in the hand, and loose things to pick up and throw |
| `ctx.env` | sky, fog, sun, ambient light, the floor |
| `ctx.ui`, `ctx.audio` | a HUD overlay and toasts; Web Audio and positional sound |
| `ctx.saved`, `ctx.onSave`, `ctx.game` | what the module keeps in the saved game; snapshots, loading, restarting |
| `ctx.state`, `ctx.events`, `ctx.provide`, `ctx.use` | sharing data and APIs between modules |
| `ctx.addon` | three.js addons such as `Sky`, `SimplexNoise`, `Reflector` |

The conventions around these (where a prop appears, which button uses it, when
a world saves) are defaults written into the prompt, not rules in the engine.
If you ask for something to work differently, the AI builds it that way.

## Safety

- **The AI's code runs in your browser page**, with everything a page can do.
  It is not sandboxed. It cannot read your files or your API key, but it can
  make network requests, including to the game's own server, and it shares the
  page with the game.
- **A saved world is code.** Loading a world someone else made runs their
  JavaScript in your browser. Only load worlds from people you trust, or read
  the `.js` files first.
- **The server listens on your own computer only** (`127.0.0.1`). Anyone who
  can reach it can spend your API key, so do not expose it to a network.
- **Headset mode opens one HTTPS port on your local network.** A device has to
  enter the six-digit pairing code from your terminal before it can do
  anything. The certificate and the list of paired devices are kept in
  `.void-vr/`; delete that folder to unpair everything.
- **Your data stays in the project folder.** `worlds/`, `saves/`,
  `void.settings.json`, `.void-vr/` and `.env*` files are in `.gitignore`.

## Status and known limits

This is the first public version. Expect bugs.

- A world can still crash or freeze when the AI's code or the physics goes
  wrong in a way the game does not catch, for example an object thrown far out
  of the world. Reloading the page brings the world back.
- VR was developed largely against a Quest 2 emulator. Frame rate, comfort and
  the pairing flow on real hardware have had little testing. The Worlds and
  Settings menus are not available inside VR.
- Props are held in one hand. Two-handed objects are something the AI has to
  build itself each time you ask, so results vary.
- Worlds keep only what the AI chose to save. Loose physics objects and
  creatures return to where they were built unless a module saves them.
- Voice works in VR only, and in English only.
- There are no automated tests in the repository.
- Tested on macOS with Chrome. Other systems are untried.

## Project layout

```
server/api.ts            /api routes: model proxy, worlds, saves, settings
server/prompt.ts         what the in-game AI is told, and its tool definitions
server/claude-code.ts    the other backend: Claude Code on a Claude plan
server/models.ts         the models on the settings page
server/settings.ts       settings and their defaults
server/store.ts          worlds, saves and saved games on disk
server/vr.ts             headset mode: HTTPS door, pairing, speech to text
src/main.ts              start-up, chat commands, autosave
src/ai/                  agent loop and tool implementations
src/engine/              render loop, player, physics, environment, module runtime
src/engine/props.ts      things the player holds, carries and throws
src/engine/interact.ts   things the player operates by pointing or touching
src/engine/savegame.ts   the saved game and its snapshots
src/vr/                  the VR session: headset, controllers, voice, in-world panels
src/ui/                  chat overlay and the worlds/settings menu
scripts/vr-setup.sh      one-time voice setup
worlds/default/          the world being played (created when you play)
saves/                   named saves (created when you save)
```

`npm run typecheck` checks the TypeScript.

## License

[MIT](LICENSE)
