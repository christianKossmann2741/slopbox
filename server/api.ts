import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import { loadEnv, type Plugin } from 'vite';
import { ClaudeCodeBackend, claudeCodeProfiles } from './claude-code.ts';
import { MODELS, modelInfo } from './models.ts';
import { buildSystemPrompt, TOOLS } from './prompt.ts';
import { defaultSettings, SettingsStore, type Settings } from './settings.ts';
import { isValidModuleId, StaleGame, WorldStore } from './store.ts';
import { HeadsetMode } from './vr.ts';

/**
 * The game's whole backend, mounted on the Vite dev server under /api.
 *
 *   POST   /api/chat                 one model turn, streamed back as NDJSON
 *   POST   /api/probe                a small timed request, for the speed test
 *   GET    /api/claude-code          who Claude Code is signed in as
 *   POST   /api/transcribe           speech (16 kHz PCM) to text, with local Whisper
 *   POST   /api/pair                 pair a device on the network (headset mode)
 *   GET    /api/settings             settings, the model list, key status
 *   PUT    /api/settings             change settings
 *   GET    /api/world                the live world's modules, in creation order, and its saved game
 *   PUT    /api/world/state          keep the running game's saved data
 *   PUT    /api/world/modules/:id    save a module
 *   DELETE /api/world/modules/:id    delete a module
 *   DELETE /api/world                wipe the live world
 *   GET    /api/saves                the named saves
 *   POST   /api/saves                save the live world under a name
 *   POST   /api/saves/:slug/load     replace the live world with a save
 *   DELETE /api/saves/:slug          delete a save
 *   GET    /api/saves/:slug/thumb    its screenshot
 *
 * The agent loop itself lives in the browser, because that is where the tools
 * run. This server only holds what the browser must not: the API key.
 */

/**
 * Where the API key is looked for, in this order. The first name is for giving
 * the game a key of its own, apart from the one other tools on the machine use.
 */
const KEY_VARIABLES = ['ANTHROPIC_SECOND_API_KEY', 'ANTHROPIC_API_KEY'];
/** The name to tell someone who has no key yet. */
const USUAL_KEY_VARIABLE = 'ANTHROPIC_API_KEY';

interface FoundKey {
  variable: string;
  value: string;
}

function keyFrom(env: Record<string, string | undefined>): FoundKey | undefined {
  for (const variable of KEY_VARIABLES) {
    const value = env[variable]?.trim();
    if (value) return { variable, value };
  }
  return undefined;
}

/** The variable the key in use came from, for error messages. */
let keyVariable = USUAL_KEY_VARIABLE;

const MAX_BODY_BYTES = 64 * 1024 * 1024; // conversations carry screenshots
const MAX_STREAM_RETRIES = 2;

/**
 * Ask the player's own shell for the key.
 *
 * The key lives in their shell profile, which only terminals read. A server
 * started any other way (an editor's run button, an app's task runner, a
 * terminal opened before the key was added) never sees it, so when the
 * environment has no key we start the login shell once and read it from there.
 * Profiles are free to print things, hence the markers around the values.
 */
function keyFromLoginShell(): Promise<FoundKey | undefined> {
  const shell = process.env.SHELL || '/bin/zsh';
  const mark = '__void_key__';
  return new Promise((resolve) => {
    const child = execFile(
      shell,
      // Prints: mark, first value, mark, second value, mark.
      ['-ilc', `printf '%s' ${mark}${KEY_VARIABLES.map((name) => ` "$${name}" ${mark}`).join('')}`],
      { timeout: 10_000, encoding: 'utf8' },
      (_err, stdout) => {
        // The exit code says little (profiles often end on a failing command),
        // so judge by whether the markers came back with the values between them.
        const parts = stdout.split(mark);
        if (parts.length < KEY_VARIABLES.length + 2) return resolve(undefined);
        const values = parts.slice(1, KEY_VARIABLES.length + 1);
        resolve(keyFrom(Object.fromEntries(KEY_VARIABLES.map((name, i) => [name, values[i]]))));
      },
    );
    child.stdin?.end();
  });
}

function readRaw(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRaw(req);
  try {
    return raw.length ? JSON.parse(raw.toString('utf8')) : {};
  } catch {
    throw new Error('Request body is not valid JSON');
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function describeApiError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) {
    return `The Anthropic API rejected the key. Check ${keyVariable} in your shell profile or .env.local, then restart the game.`;
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return `The API key is not allowed to do this: ${err.message}`;
  }
  if (err instanceof Anthropic.RateLimitError) {
    return 'Rate limited by the Anthropic API. Wait a moment and try again.';
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return 'Could not reach the Anthropic API. Check your network connection.';
  }
  if (err instanceof Anthropic.APIError) {
    return `Anthropic API error${err.status ? ` ${err.status}` : ''}: ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** The speed test asks for a fixed, small piece of writing so runs are comparable. */
const PROBE_PROMPT =
  'Speed test. Do not call any tool. Reply with only JavaScript, no commentary: a function `makeLampPost(THREE)` ' +
  'that returns a THREE.Group shaped like a street lamp, about 40 lines.';

export function voidApi(): Plugin {
  let settings: SettingsStore;
  let store: WorldStore;
  let systemPrompt: string;
  let key: FoundKey | undefined;
  let client: Anthropic | null = null;
  /** The other way to run the AI: Claude Code on this machine, on the player's Claude plan. */
  let claudeCode: ClaudeCodeBackend;
  /** Network access for a VR headset, pairing, and speech to text. */
  let headset: HeadsetMode;

  async function getClient(): Promise<Anthropic | null> {
    key ??= await keyFromLoginShell();
    if (!key) return null;
    keyVariable = key.variable;
    client ??= new Anthropic({ apiKey: key.value });
    return client;
  }

  const missingKey = `No API key found. Export ${USUAL_KEY_VARIABLE} in your shell profile (for example ~/.zshrc), or put it in a .env.local file next to package.json.`;

  /** One model request, shaped by the settings and by what the chosen model supports. */
  function requestParams(current: Settings, role: 'main' | 'builder', messages: Anthropic.Beta.BetaMessageParam[]) {
    const model = role === 'builder' && current.builderModel ? current.builderModel : current.model;
    const info = modelInfo(model);
    return {
      model,
      max_tokens: 64000,
      // Policy declines are retried server-side on the model's default
      // fallback instead of dead-ending the player's request.
      ...(info?.fallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      // Builders turn a finished brief into code; the design thinking is done.
      output_config: { effort: role === 'builder' ? ('low' as const) : current.effort },
      ...(current.fast && info?.fast ? { speed: 'fast' as const } : {}),
      // Two cache points. The one on the system prompt is shared by every
      // request (each conversation, every builder, the speed test); the
      // top-level one follows the end of the conversation as it grows.
      cache_control: { type: 'ephemeral' as const },
      system: [{ type: 'text' as const, text: systemPrompt, cache_control: { type: 'ephemeral' as const } }],
      tools: TOOLS,
      messages,
    };
  }

  type Send = (event: Record<string, unknown>) => void;

  /** Stream one model turn to the browser as events. Never throws; failures become an `error` event. */
  async function streamTurn(anthropic: Anthropic, params: ReturnType<typeof requestParams>, send: Send, abort: AbortController) {
    for (let attempt = 0; ; attempt++) {
      // The browser runs each tool call the moment its input has streamed in,
      // so once one has completed this attempt can no longer be taken back.
      let committed = false;
      const toolBlocks = new Set<number>();
      try {
        const stream = anthropic.beta.messages.stream(params, { signal: abort.signal });

        for await (const event of stream) {
          if (event.type === 'content_block_start') {
            const block = event.content_block;
            if (block.type === 'tool_use') {
              toolBlocks.add(event.index);
              send({ type: 'tool_start', index: event.index, id: block.id, name: block.name });
            } else if (block.type === 'thinking') {
              send({ type: 'thinking' });
            }
          } else if (event.type === 'content_block_delta') {
            if (event.delta.type === 'text_delta') {
              send({ type: 'text', text: event.delta.text });
            } else if (event.delta.type === 'input_json_delta') {
              send({ type: 'tool_delta', index: event.index, json: event.delta.partial_json });
            }
          } else if (event.type === 'content_block_stop' && toolBlocks.has(event.index)) {
            committed = true;
            send({ type: 'tool_done', index: event.index });
          }
        }

        const message = await stream.finalMessage();
        send({
          type: 'message',
          message: {
            role: message.role,
            content: message.content,
            stop_reason: message.stop_reason,
            usage: message.usage,
            model: message.model,
          },
          fast: 'speed' in params,
        });
        return;
      } catch (err) {
        if (abort.signal.aborted) return;
        // With eager tool-input streaming, a tool input the SDK cannot parse
        // (or a dropped connection) surfaces as a non-API error. Re-issue the
        // turn a couple of times; real API errors go straight to the player.
        if (!(err instanceof Anthropic.APIError) && !committed && attempt < MAX_STREAM_RETRIES) {
          send({ type: 'reset' });
          continue;
        }
        send({ type: 'error', message: describeApiError(err) });
        return;
      }
    }
  }

  /**
   * One turn, or `batch`: several builder turns streamed over this one
   * connection, each event tagged with its `stream` number. Browsers allow
   * only six connections to a host, which a handful of builders plus the
   * main turn would use up, stalling everything else the game sends.
   */
  async function handleChat(req: IncomingMessage, res: ServerResponse) {
    type Messages = Anthropic.Beta.BetaMessageParam[];
    const body = (await readBody(req)) as {
      messages?: Messages;
      batch?: { messages?: Messages }[];
      role?: unknown;
      conversation?: unknown;
    };
    const isMessages = (value: unknown): value is Messages => Array.isArray(value) && value.length > 0;
    const batch = Array.isArray(body.batch) ? body.batch.map((item) => item?.messages) : null;
    if (batch ? batch.length === 0 || batch.length > 16 || !batch.every(isMessages) : !isMessages(body.messages)) {
      return sendJson(res, 400, { error: 'messages must be a non-empty array' });
    }
    const role = batch || body.role === 'builder' ? 'builder' : 'main';

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    const send: Send = (event) => {
      if (!res.writableEnded) res.write(JSON.stringify(event) + '\n');
    };

    const current = await settings.get();
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });

    if (current.backend === 'claude-code') {
      if (batch) {
        // Each builder would need a Claude Code process of its own; the
        // browser does not ask for parallel building on this backend.
        batch.forEach((_, stream) => send({ type: 'error', message: 'Parallel building needs the API key backend.', stream }));
      } else {
        const conversation = typeof body.conversation === 'string' && body.conversation ? body.conversation : 'main';
        await claudeCode.turn(conversation, body.messages as Messages, current, send, abort.signal);
      }
      return res.end();
    }

    const anthropic = await getClient();
    if (!anthropic) {
      send({ type: 'error', message: missingKey });
      return res.end();
    }

    if (batch) {
      await Promise.all(
        (batch as Messages[]).map((messages, stream) =>
          streamTurn(anthropic, requestParams(current, role, messages), (event) => send({ ...event, stream }), abort),
        ),
      );
    } else {
      await streamTurn(anthropic, requestParams(current, role, body.messages as Messages), send, abort);
    }
    res.end();
  }

  /** Time one small request with the current settings. */
  async function handleProbe(res: ServerResponse) {
    const current = await settings.get();
    if (current.backend === 'claude-code') {
      try {
        return sendJson(res, 200, await claudeCode.probe(current, PROBE_PROMPT));
      } catch (err) {
        return sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    const anthropic = await getClient();
    if (!anthropic) return sendJson(res, 400, { error: missingKey });
    const params = requestParams(current, 'main', [{ role: 'user', content: PROBE_PROMPT }]);
    const started = performance.now();
    let first: number | null = null;
    let firstText: number | null = null;
    try {
      const stream = anthropic.beta.messages.stream({ ...params, max_tokens: 4000 });
      for await (const event of stream) {
        if (event.type !== 'content_block_start' && event.type !== 'content_block_delta') continue;
        first ??= performance.now();
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') firstText ??= performance.now();
      }
      const message = await stream.finalMessage();
      const total = performance.now() - started;
      const writing = (performance.now() - (first ?? started)) / 1000;
      sendJson(res, 200, {
        model: message.model,
        fast: 'speed' in params,
        firstTokenMs: Math.round((first ?? performance.now()) - started),
        firstTextMs: firstText === null ? null : Math.round(firstText - started),
        totalMs: Math.round(total),
        outputTokens: message.usage.output_tokens,
        tokensPerSecond: writing > 0 ? Math.round(message.usage.output_tokens / writing) : null,
      });
    } catch (err) {
      sendJson(res, 502, { error: describeApiError(err) });
    }
  }

  async function handleRest(req: IncomingMessage, res: ServerResponse, route: string) {
    const method = req.method ?? 'GET';

    if (route === '/probe' && method === 'POST') return handleProbe(res);

    if (route === '/settings') {
      if (method === 'PUT') await settings.update(await readBody(req));
      else if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
      const current = await settings.get();
      // Start Claude Code ahead of the first message; it takes a few seconds.
      if (current.backend === 'claude-code') claudeCode.warm(current);
      return sendJson(res, 200, {
        settings: current,
        models: MODELS,
        key: { found: (await getClient()) !== null, variable: key?.variable ?? USUAL_KEY_VARIABLE },
        claudeCode: { profiles: claudeCodeProfiles() },
      });
    }

    if (route === '/claude-code' && method === 'GET') {
      return sendJson(res, 200, await claudeCode.account(await settings.get()));
    }

    if (route === '/world' && method === 'GET') {
      const world = await store.list();
      return sendJson(res, 200, { modules: world.modules, ...world.info, state: world.state });
    }
    if (route === '/world/state' && method === 'PUT') {
      try {
        return sendJson(res, 200, { rev: await store.saveState(await readBody(req)) });
      } catch (err) {
        if (err instanceof StaleGame) return sendJson(res, 409, { error: err.message, stale: true });
        throw err;
      }
    }
    if (route === '/world' && method === 'DELETE') {
      await store.clear();
      return sendJson(res, 200, { ok: true });
    }
    const moduleRoute = /^\/world\/modules\/([^/]+)$/.exec(route);
    if (moduleRoute) {
      const id = decodeURIComponent(moduleRoute[1]);
      if (!isValidModuleId(id)) return sendJson(res, 400, { error: 'Invalid module id' });
      if (method === 'PUT') {
        const body = (await readBody(req)) as { summary?: unknown; code?: unknown };
        if (typeof body.code !== 'string') return sendJson(res, 400, { error: 'code must be a string' });
        await store.save({ id, summary: typeof body.summary === 'string' ? body.summary : '', code: body.code });
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'DELETE') {
        await store.remove(id);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (route === '/saves' && method === 'GET') {
      return sendJson(res, 200, { saves: await store.saves() });
    }
    if (route === '/saves' && method === 'POST') {
      const body = (await readBody(req)) as { name?: unknown; thumbnail?: unknown; player?: unknown; state?: unknown };
      if (typeof body.name !== 'string' || !body.name.trim()) {
        return sendJson(res, 400, { error: 'Give the world a name first' });
      }
      return sendJson(res, 200, { save: await store.saveAs(body.name, body) });
    }
    const saveRoute = /^\/saves\/([^/]+)(\/load|\/thumb)?$/.exec(route);
    if (saveRoute) {
      const slug = decodeURIComponent(saveRoute[1]);
      if (!isValidModuleId(slug)) return sendJson(res, 400, { error: 'Invalid save name' });
      if (saveRoute[2] === '/load' && method === 'POST') {
        const loaded = await store.loadSave(slug);
        return sendJson(res, 200, { modules: loaded.modules, ...loaded.info, player: loaded.player, state: loaded.state });
      }
      if (saveRoute[2] === '/thumb' && method === 'GET') {
        const image = await store.thumbnail(slug);
        if (!image) return sendJson(res, 404, { error: 'No screenshot' });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'no-store');
        return res.end(image);
      }
      if (!saveRoute[2] && method === 'DELETE') {
        await store.deleteSave(slug);
        return sendJson(res, 200, { ok: true });
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  return {
    name: 'void-api',
    configResolved(config) {
      const env = { ...loadEnv(config.mode, config.root, ['ANTHROPIC_', 'VOID_']), ...process.env };
      key = keyFrom(env);
      // Everything the game writes (the live world, saves, settings) lives
      // under one folder, the project root unless VOID_DATA_DIR points elsewhere.
      const dataDir = env.VOID_DATA_DIR ? path.resolve(env.VOID_DATA_DIR) : config.root;
      settings = new SettingsStore(path.join(dataDir, 'void.settings.json'), defaultSettings(env));
      headset = new HeadsetMode({ dataDir, root: config.root, env, log: (text) => console.log(text) });
      store = new WorldStore(dataDir);
      const threePkg = JSON.parse(
        fs.readFileSync(path.join(config.root, 'node_modules', 'three', 'package.json'), 'utf8'),
      ) as { version: string };
      systemPrompt = buildSystemPrompt(`r${threePkg.version.split('.')[1]}`);
      claudeCode = new ClaudeCodeBackend(systemPrompt, TOOLS);
      process.once('exit', () => claudeCode.closeAll());
    },
    // Runs when the dev server shuts down or restarts: stop the Claude Code processes with it.
    closeBundle() {
      claudeCode?.closeAll();
      headset?.close();
    },
    configureServer(server) {
      server.httpServer?.once('listening', () => {
        const address = server.httpServer?.address();
        if (address && typeof address === 'object') {
          headset.open(address.port).catch((err) => console.error(`[void] headset mode failed to start: ${err.message}`));
        }
      });
      server.middlewares.use('/api', (req, res) => {
        const route = (req.url ?? '/').split('?')[0];
        const run = (async () => {
          // Devices on the network must be paired before they may use anything here.
          if (await headset.guard(req, res, route, () => readBody(req))) return;
          if (route === '/chat' && req.method === 'POST') return handleChat(req, res);
          if (route === '/transcribe' && req.method === 'POST') {
            const started = performance.now();
            const text = await headset.transcribe(await readRaw(req), (await settings.get()).voiceLanguage);
            return sendJson(res, 200, { text, ms: Math.round(performance.now() - started) });
          }
          return handleRest(req, res, route);
        })();
        run.catch((err: unknown) => {
          if (res.headersSent) res.end();
          else sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        });
      });
    },
  };
}
