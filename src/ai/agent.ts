import type Anthropic from '@anthropic-ai/sdk';
import type * as THREE from 'three';
import type { ModelInfo, Settings } from '../api';
import type { Engine } from '../engine/engine';
import { executeTool, type ToolOutcome } from './tools';

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlock;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

interface Usage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

interface FinalMessage {
  role: 'assistant';
  content: ContentBlock[];
  stop_reason: string | null;
  usage?: Usage;
  model?: string;
}

/** A tool call as the game sees it: the three fields of a tool_use block. */
interface Call {
  id: string;
  name: string;
  input: unknown;
}

/** Lines the server streams back for one model turn (see server/api.ts). */
type ServerEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking' }
  | { type: 'tool_start'; index: number; id: string; name: string }
  | { type: 'tool_delta'; index: number; json: string }
  | { type: 'tool_done'; index: number }
  | { type: 'reset' }
  | { type: 'message'; message: FinalMessage; fast?: boolean; session?: boolean }
  | { type: 'error'; message: string };

export type ActivityState = 'active' | 'done' | 'failed';

/** What the agent tells the chat overlay. */
export interface AgentView {
  setBusy(busy: boolean): void;
  /** Streamed assistant text. Consecutive calls extend the same message until endText(). */
  appendText(delta: string): void;
  endText(): void;
  /** The turn in progress arrived in full; what it put on screen is now permanent. */
  commit(): void;
  /** Drop whatever is on screen from the turn in progress (the server is retrying it). */
  discardPartial(): void;
  /**
   * Create or update the one-line status of a tool call. `quiet` lines disappear
   * once done. Calls that share a `group` (the module they touch) collapse into
   * a single line, so five edits to one module do not fill the log.
   */
  activity(key: string, text: string, state: ActivityState, quiet?: boolean, group?: string | null): void;
  note(text: string, kind?: 'info' | 'error' | 'stat'): void;
}

export interface AgentOptions {
  settings(): Settings;
  models(): ModelInfo[];
  /** Whether the player is in a VR headset right now. */
  inVr(): boolean;
}

/** One model turn can call tools many times; this only guards against a runaway loop. */
const MAX_STEPS = 40;
const QUIET_TOOLS = new Set(['look', 'run_js', 'read_module', 'build_parts']);
/** Calls that change the world and need no follow-up from the model when they succeed. */
const BUILD_TOOLS = new Set(['set_module', 'edit_module', 'remove_module', 'build_parts']);
const MAX_PARTS = 8;
const BUILDER_ATTEMPTS = 3;

const round = (n: number) => Math.round(n * 100) / 100;
const fmt = (v: THREE.Vector3) => `${round(v.x)}, ${round(v.y)}, ${round(v.z)}`;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function activeLabel(name: string, moduleId: string | null, chars: number): string {
  const size = chars > 400 ? ` · ${(chars / 1000).toFixed(1)}k` : '';
  switch (name) {
    case 'set_module':
      return moduleId ? `${moduleId} · taking shape${size}` : 'taking shape';
    case 'edit_module':
      return moduleId ? `${moduleId} · changing` : 'changing';
    case 'remove_module':
      return moduleId ? `${moduleId} · dissolving` : 'dissolving';
    case 'build_parts':
      return 'planning the parts';
    case 'look':
      return 'looking at the world';
    default:
      return 'working';
  }
}

function doneLabel(call: Call, outcome: ToolOutcome): string {
  const id = isRecord(call.input) && typeof call.input.id === 'string' ? call.input.id : null;
  const prefix = id ? `${id} · ` : '';
  if (outcome.isError) return `${prefix}${outcome.note ?? 'failed'}`;
  if (call.name === 'remove_module') return `${prefix}dissolved`;
  return `${prefix}${outcome.note ?? 'done'}`;
}

/** Read the server's newline-delimited events off a streamed response. */
async function* readEvents(response: Response): AsyncGenerator<ServerEvent & { stream?: number }> {
  if (!response.ok || !response.body) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error ?? `The game server answered ${response.status}.`);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) yield JSON.parse(line);
    }
  }
}

/** A queue one side fills and the other reads with `for await`. */
class Channel<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  private failure: unknown = null;

  push(item: T) {
    this.items.push(item);
    this.wake?.();
  }

  end(failure: unknown = null) {
    this.ended = true;
    this.failure = failure;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      while (this.items.length > 0) yield this.items.shift() as T;
      if (this.ended) {
        if (this.failure) throw this.failure;
        return;
      }
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }
}

/** What one player request cost in time and tokens, shown after it finishes. */
class Stats {
  readonly started = performance.now();
  firstBuild: number | null = null;
  /** When the builds were done, if the request then went on a little longer without changing anything. */
  finished: number | null = null;
  requests = 0;
  output = 0;
  /** Dollars, or null once a request ran on a model with no known price. */
  cost: number | null = 0;
  /** The request ran through Claude Code, so it counts against a Claude plan rather than costing dollars. */
  onPlan = false;

  add(message: FinalMessage, fast: boolean, models: ModelInfo[], onPlan: boolean) {
    this.requests++;
    const usage = message.usage ?? {};
    this.output += usage.output_tokens ?? 0;
    if (onPlan) {
      this.onPlan = true;
      return;
    }
    const model = models.find((m) => m.id === message.model);
    const price = model ? (fast && model.fast ? model.fast : model) : null;
    if (!price || this.cost === null) {
      this.cost = null;
      return;
    }
    this.cost +=
      ((usage.input_tokens ?? 0) * price.inputPrice +
        (usage.cache_creation_input_tokens ?? 0) * price.inputPrice * 1.25 +
        (usage.cache_read_input_tokens ?? 0) * price.inputPrice * 0.1 +
        (usage.output_tokens ?? 0) * price.outputPrice) /
      1e6;
  }

  summary(): string {
    const seconds = (from: number) => `${((from - this.started) / 1000).toFixed(1)} s`;
    const parts: string[] = [];
    if (this.firstBuild !== null) parts.push(`first thing after ${seconds(this.firstBuild)}`);
    parts.push(`done in ${seconds(this.finished ?? performance.now())}`);
    parts.push(`${this.requests} ${this.requests === 1 ? 'request' : 'requests'}`);
    parts.push(`${this.output >= 1000 ? `${(this.output / 1000).toFixed(1)}k` : this.output} tokens written`);
    if (this.onPlan) parts.push('on your Claude plan');
    else if (this.cost !== null) parts.push(`about $${this.cost < 0.01 ? this.cost.toFixed(3) : this.cost.toFixed(2)}`);
    return parts.join(' · ');
  }
}

interface TurnOptions {
  role: 'main' | 'builder';
  /** Show the model's text in the chat. Builders work silently. */
  showText: boolean;
  /** A builder may only touch its own module. */
  onlyModule?: string;
  stats: Stats;
}

interface Turn {
  message: FinalMessage;
  /** Tool calls that were run while the turn was still streaming, by tool_use id. */
  early: Map<string, Promise<ToolOutcome>>;
  /**
   * The server holds this conversation in a live session (the Claude Code
   * backend) that is now waiting on these tool calls, so their results must
   * be sent back at once rather than kept for the next player message.
   */
  session: boolean;
}

/**
 * The agent loop, run from the browser because that is where the tools act:
 * each step asks the server for one model turn, performs the requested tool
 * calls against the live game, and sends the results back until the model is
 * done.
 *
 * Three things keep the wait short. A tool call runs the moment its input has
 * finished streaming, while the model is still writing the next one, so a
 * scene made of several modules fills in piece by piece. A turn that said its
 * piece and whose builds all succeeded ends there, without a further request
 * just to hear "done". And `build_parts` hands the parts of a big scene to
 * several model requests that write at the same time.
 *
 * History is strictly append-only: the model's turns (including its thinking
 * blocks) are stored and replayed exactly as received.
 */
export class Agent {
  private messages: MessageParam[] = [];
  /**
   * Results of the last turn's tool calls when that turn was ended early. The
   * API wants every tool call answered, so they open the next player message.
   */
  private owed: ToolResult[] = [];
  /** Names this conversation to the server, which may be keeping it in a session of its own. */
  private conversation = crypto.randomUUID();
  private queue: Promise<void> = Promise.resolve();
  private abort: AbortController | null = null;
  private generation = 0;
  private pending = 0;
  /** One-off facts for the next world-state block, e.g. modules that failed to load at startup. */
  private notices: string[] = [];

  constructor(
    private engine: Engine,
    private view: AgentView,
    private options: AgentOptions,
  ) {}

  get busy() {
    return this.pending > 0;
  }

  addNotice(text: string) {
    this.notices.push(text);
  }

  /** Queue a player message. Messages sent while the AI is working run in order afterwards. */
  send(text: string): Promise<void> {
    const generation = this.generation;
    this.pending++;
    this.view.setBusy(true);
    this.queue = this.queue.then(async () => {
      try {
        if (generation === this.generation) await this.runTurn(text);
      } finally {
        this.pending--;
        if (this.pending === 0) this.view.setBusy(false);
      }
    });
    return this.queue;
  }

  /** Interrupt the current turn and drop anything queued behind it. */
  stop() {
    this.generation++;
    this.abort?.abort();
  }

  /** Start a fresh conversation. The world itself is untouched. */
  reset() {
    this.stop();
    this.messages = [];
    this.owed = [];
    this.notices = [];
    this.conversation = crypto.randomUUID();
  }

  /** Parallel building is a setting, and only exists on the API backend. */
  private get parallel() {
    const settings = this.options.settings();
    return settings.parallel && settings.backend === 'api';
  }

  private worldState(forBuilder = false): string {
    const { player, modules } = this.engine;
    const settings = this.options.settings();
    const vr = this.options.inVr();
    const lines = ['<world_state>'];
    if (vr) lines.push('vr: yes. The player is in a VR headset with two controllers; the VR notes apply.');
    lines.push(
      `player: feet at (${fmt(player.position)}), looking along (${fmt(player.getHeadForward())})` +
        (player.flying ? ', flying' : player.grounded ? '' : ', in the air'),
    );
    const target = this.engine.lookTarget();
    const pointer = vr ? 'right hand points' : 'crosshair:';
    lines.push(
      target
        ? `${pointer} ${vr ? 'at' : 'on'} ${target.moduleId ? `module "${target.moduleId}"` : 'the void floor'} at (${fmt(target.point)}), ${round(target.distance)} m away`
        : `${pointer} ${vr ? 'at' : 'on'} nothing (open space)`,
    );
    for (const held of this.engine.props.describe()) lines.push(held);
    const list = modules.list();
    if (list.length === 0) {
      lines.push('modules: none. The world is the empty white void.');
    } else {
      lines.push('modules:');
      for (const m of list) lines.push(`- ${m.id}: ${m.summary}`);
    }
    if (forBuilder) {
      lines.push('</world_state>');
      return lines.join('\n');
    }

    const off = [!settings.selfCheck && 'look', !this.parallel && 'build_parts'].filter(Boolean);
    if (off.length > 0) lines.push(`switched off by the player, do not call: ${off.join(', ')}`);
    const errors = modules.takeErrors();
    if (errors.length > 0 || this.notices.length > 0) {
      lines.push('problems:');
      for (const e of errors) for (const text of e.errors) lines.push(`- module "${e.id}" ${text}`);
      for (const notice of this.notices) lines.push(`- ${notice}`);
      this.notices = [];
    }
    lines.push('</world_state>');
    return lines.join('\n');
  }

  private async runTurn(text: string) {
    const abort = new AbortController();
    this.abort = abort;
    const stats = new Stats();
    const owed = this.owed;
    this.owed = [];
    this.messages.push({
      role: 'user',
      content: [...owed, { type: 'text', text: this.worldState() }, { type: 'text', text }],
    });

    try {
      // Set when the model has said its line and its builds all worked, but it
      // still has to be answered (see below): what it adds then is not shown.
      let settled = false;
      for (let step = 0; step < MAX_STEPS; step++) {
        const { message, early, session } = await this.requestTurn(this.messages, abort.signal, {
          role: 'main',
          showText: !settled,
          stats,
        });
        this.view.commit();

        if (message.stop_reason === 'refusal') {
          // Nothing from a declined turn is kept, and on the first step the
          // request itself is withdrawn so it does not shadow the next one.
          if (step === 0) {
            this.messages.pop();
            this.owed = owed;
          }
          this.view.note('The AI declined that request.', 'info');
          return;
        }

        this.messages.push({ role: 'assistant', content: message.content as Anthropic.Beta.BetaContentBlockParam[] });
        const calls = message.content.filter((b) => b.type === 'tool_use') as Call[];
        if (calls.length === 0) {
          if (message.stop_reason === 'max_tokens') this.view.note('The reply was cut off for length.', 'info');
          break;
        }

        const truncated = message.stop_reason === 'max_tokens';
        const results: ToolResult[] = [];
        let failed = false;
        for (const call of calls) {
          const outcome = await (early.get(call.id) ?? this.perform(call, { truncated, signal: abort.signal, stats }));
          failed ||= Boolean(outcome.isError);
          results.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: outcome.content,
            ...(outcome.isError ? { is_error: true } : {}),
          });
        }

        if (abort.signal.aborted) {
          this.messages.push({ role: 'user', content: results });
          this.view.note('Stopped.', 'info');
          return;
        }

        // The model was told: say your line first, then build, and if every
        // build succeeds the turn ends there. That saves a whole request whose
        // only purpose would be to hear that it worked.
        const firstCall = message.content.findIndex((b) => b.type === 'tool_use');
        const spoke = message.content.some((b, i) => i < firstCall && b.type === 'text' && b.text.trim() !== '');
        settled = !failed && !truncated && (spoke || settled) && calls.every((c) => BUILD_TOOLS.has(c.name));
        if (settled && !session) {
          this.owed = results;
          break;
        }
        // With a live session (Claude Code) the model is waiting on these
        // results and has to get them, so the turn cannot simply end. The
        // world is finished all the same, which is the moment to time.
        stats.finished = settled ? performance.now() : null;

        this.messages.push({ role: 'user', content: results });
        if (step === MAX_STEPS - 1) {
          this.view.note('Stopped after a very long chain of steps. Ask again to continue.', 'info');
        }
      }
      if (this.options.settings().showTimings) this.view.note(stats.summary(), 'stat');
    } catch (err) {
      this.view.discardPartial();
      if (abort.signal.aborted) this.view.note('Stopped.', 'info');
      else this.view.note(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }

  /** Run one tool call against the game and reflect the outcome in the chat log. Never throws. */
  private async perform(
    call: Call,
    context: { truncated?: boolean; onlyModule?: string; signal: AbortSignal; stats: Stats },
  ): Promise<ToolOutcome> {
    const settings = this.options.settings();
    const moduleId = isRecord(call.input) && typeof call.input.id === 'string' ? call.input.id : null;
    let outcome: ToolOutcome;

    if (context.truncated) {
      // The turn hit max_tokens mid-call, so this input may be a cut-off
      // fragment that merely looks complete. Never run it.
      outcome = {
        content:
          'This tool call was cut off by the output limit and was not run. Split the work into smaller modules and try again.',
        isError: true,
        note: 'cut off before it was complete',
      };
    } else if (context.onlyModule && !(['set_module', 'edit_module', 'read_module'].includes(call.name) && moduleId === context.onlyModule)) {
      outcome = {
        content: `Not run. As a builder you may only write module "${context.onlyModule}", with set_module.`,
        isError: true,
        note: 'outside this part',
      };
    } else if (call.name === 'look' && !settings.selfCheck) {
      outcome = { content: 'Looking is switched off in the player\'s settings. Carry on without it.', isError: true, note: 'looking is switched off' };
    } else if (call.name === 'build_parts') {
      outcome = this.parallel
        ? await this.buildParts(call.input, context.signal, context.stats).catch((err) => failure(err))
        : {
            content: 'build_parts is switched off in the player\'s settings. Write the modules yourself with set_module.',
            isError: true,
            note: 'parallel building is switched off',
          };
    } else {
      outcome = await executeTool(this.engine, call.name, call.input).catch((err) => failure(err));
    }

    if (!outcome.isError && (call.name === 'set_module' || call.name === 'edit_module')) {
      context.stats.firstBuild ??= performance.now();
    }
    this.view.activity(
      call.id,
      doneLabel(call, outcome),
      outcome.isError ? 'failed' : 'done',
      QUIET_TOOLS.has(call.name) && !outcome.isError,
      call.name === 'build_parts' ? null : moduleId,
    );
    return outcome;
  }

  // --- Parallel building --------------------------------------------------

  /**
   * Write several modules at the same time, each by its own model request.
   * The main model has already done the design and wrote a brief per part;
   * the builders only turn their brief into code.
   */
  private async buildParts(input: unknown, signal: AbortSignal, stats: Stats): Promise<ToolOutcome> {
    const parts = isRecord(input) && Array.isArray(input.parts) ? input.parts : null;
    const shared = isRecord(input) && typeof input.shared === 'string' ? input.shared : '';
    const valid =
      parts !== null &&
      parts.length > 0 &&
      parts.every(
        (p): p is { id: string; summary: string; brief: string } =>
          isRecord(p) && typeof p.id === 'string' && typeof p.summary === 'string' && typeof p.brief === 'string',
      );
    if (!valid) {
      return {
        content: JSON.stringify({ INVALID_JSON: JSON.stringify(input ?? null).slice(0, 2000) }),
        isError: true,
        note: 'the tool call arrived malformed',
      };
    }
    if (parts.length > MAX_PARTS) {
      return { content: `Too many parts (${parts.length}). Use at most ${MAX_PARTS} per call.`, isError: true, note: 'too many parts' };
    }
    const ids = new Set(parts.map((p) => p.id));
    if (ids.size !== parts.length) {
      return { content: 'Two parts share an id. Give every part its own module id.', isError: true, note: 'duplicate part ids' };
    }

    const world = this.worldState(true);
    const briefs = parts.map((part) => builderBrief(part, shared, world));

    // Every builder's first turn travels over one connection (see the server's
    // handleChat for why); events are sorted back out to their builder here.
    const channels = parts.map(() => new Channel<ServerEvent>());
    const pump = (async () => {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batch: briefs.map((messages) => ({ messages })) }),
        signal,
      });
      for await (const event of readEvents(response)) channels[event.stream ?? 0]?.push(event);
    })();
    pump.then(
      () => channels.forEach((channel) => channel.end()),
      (err) => channels.forEach((channel) => channel.end(err)),
    );

    const reports = await Promise.all(
      parts.map((part, i) =>
        this.runBuilder(part, briefs[i], channels[i], signal, stats).catch((err) =>
          err instanceof Error ? err.message : String(err),
        ),
      ),
    );
    const failures = reports.filter((r) => r !== null).length;
    const lines = parts.map((part, i) => `- ${part.id}: ${reports[i] === null ? 'built and running.' : `NOT built. ${reports[i]}`}`);
    return {
      content: lines.join('\n'),
      isError: failures > 0,
      note: failures > 0 ? `${failures} of ${parts.length} parts failed` : undefined,
    };
  }

  /** One builder: its own short conversation, kept only until its module runs. Returns null on success, else why it failed. */
  private async runBuilder(
    part: { id: string },
    messages: MessageParam[],
    firstTurn: AsyncIterable<ServerEvent>,
    signal: AbortSignal,
    stats: Stats,
  ): Promise<string | null> {
    let problem = 'The builder gave up.';
    for (let attempt = 0; attempt < BUILDER_ATTEMPTS; attempt++) {
      const { message, early } = await this.requestTurn(
        messages,
        signal,
        { role: 'builder', showText: false, onlyModule: part.id, stats },
        attempt === 0 ? firstTurn : undefined,
      );
      if (message.stop_reason === 'refusal') return 'The builder declined this part.';
      const calls = message.content.filter((b) => b.type === 'tool_use') as Call[];
      if (calls.length === 0) return 'The builder wrote no module.';

      const truncated = message.stop_reason === 'max_tokens';
      const results: ToolResult[] = [];
      let failed = false;
      for (const call of calls) {
        const outcome = await (early.get(call.id) ?? this.perform(call, { truncated, onlyModule: part.id, signal, stats }));
        if (outcome.isError) {
          failed = true;
          problem = typeof outcome.content === 'string' ? outcome.content : (outcome.note ?? 'It failed.');
        }
        results.push({
          type: 'tool_result',
          tool_use_id: call.id,
          content: outcome.content,
          ...(outcome.isError ? { is_error: true } : {}),
        });
      }
      if (!failed && this.engine.modules.get(part.id)) return null;
      if (signal.aborted) return 'Stopped.';
      messages.push({ role: 'assistant', content: message.content as Anthropic.Beta.BetaContentBlockParam[] });
      messages.push({ role: 'user', content: results });
    }
    return problem;
  }

  // --- One model turn -----------------------------------------------------

  /**
   * Ask the server for one model turn, relaying its progress to the view as it
   * streams and running each tool call as soon as its input is complete.
   */
  private async requestTurn(
    messages: MessageParam[],
    signal: AbortSignal,
    options: TurnOptions,
    /** Events for this turn when it already runs as part of a batch request. */
    events?: AsyncIterable<ServerEvent>,
  ): Promise<Turn> {
    events ??= readEvents(
      await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages, role: options.role, conversation: this.conversation }),
        signal,
      }),
    );

    const tools = new Map<number, { id: string; name: string; json: string }>();
    const early = new Map<string, Promise<ToolOutcome>>();
    // Early calls run one after another, in the order the model wrote them
    // (apart from build_parts, which runs alongside).
    let chain: Promise<unknown> = Promise.resolve();
    let final: FinalMessage | null = null;
    let fast = false;
    let session = false;

    const handle = (event: ServerEvent) => {
      switch (event.type) {
        case 'text':
          if (options.showText) this.view.appendText(event.text);
          break;
        case 'tool_start':
          if (options.showText) this.view.endText();
          tools.set(event.index, { id: event.id, name: event.name, json: '' });
          this.view.activity(event.id, activeLabel(event.name, null, 0), 'active', QUIET_TOOLS.has(event.name));
          break;
        case 'tool_delta': {
          const tool = tools.get(event.index);
          if (!tool) break;
          tool.json += event.json;
          // The id is the first field of the input, so it is readable long
          // before the (much larger) code that follows has finished streaming.
          const moduleId = tool.name === 'build_parts' ? null : (/"id"\s*:\s*"([^"\\]*)"/.exec(tool.json)?.[1] ?? null);
          this.view.activity(
            tool.id,
            activeLabel(tool.name, moduleId, tool.json.length),
            'active',
            QUIET_TOOLS.has(tool.name),
            moduleId,
          );
          break;
        }
        case 'tool_done': {
          const tool = tools.get(event.index);
          if (!tool) break;
          let input: unknown;
          try {
            input = JSON.parse(tool.json || '{}');
          } catch {
            // Malformed input: leave it to the end of the turn, where the
            // call is answered with an error instead of being run.
            break;
          }
          const call: Call = { id: tool.id, name: tool.name, input };
          const context = { onlyModule: options.onlyModule, signal, stats: options.stats };
          if (call.name === 'build_parts') {
            // Builders write alongside whatever the model writes next, so
            // they must not hold up the calls that follow.
            early.set(tool.id, this.perform(call, context));
          } else {
            const run = chain.then(() => this.perform(call, context));
            chain = run;
            early.set(tool.id, run);
          }
          break;
        }
        case 'reset':
          tools.clear();
          if (options.showText) this.view.discardPartial();
          break;
        case 'message':
          final = event.message;
          fast = Boolean(event.fast);
          session = Boolean(event.session);
          break;
        case 'error':
          throw new Error(event.message);
        case 'thinking':
          break;
      }
    };

    for await (const event of events) handle(event);

    if (!final) throw new Error('The connection to the AI closed before it finished.');
    const message = final as FinalMessage;
    options.stats.add(message, fast, this.options.models(), session);
    console.debug('[void] turn', options.role, message.model, message.stop_reason, message.usage);
    return { message, early, session };
  }
}

/** The whole of what a builder is told: one user message. */
function builderBrief(part: { id: string; summary: string; brief: string }, shared: string, world: string): MessageParam[] {
  return [
    {
      role: 'user',
      content: [
        'You are one of several builders writing parts of the same scene at the same moment. You cannot see the ' +
          'other parts and their builders cannot see yours, so follow the shared notes exactly: positions, sizes, ' +
          'colors and names in them are what makes the parts fit together.',
        `<shared_notes>\n${shared || '(none)'}\n</shared_notes>`,
        `<your_part id="${part.id}">\n${part.brief}\n</your_part>`,
        world,
        `Write this part now with exactly one set_module call, using the id "${part.id}" and this summary: ` +
          `"${part.summary}". The player is standing there watching the scene come together, so write it in one ` +
          'go without deliberating, and keep it compact: 40 to 90 lines unless the brief asks for more. A ' +
          'well-proportioned form with a few telling details reads better than exhaustive detail, and nobody ' +
          'will polish it afterwards, so it should be finished as it is. The parts load in no particular order, ' +
          'so look other modules up lazily (inside onUpdate or an event handler), never while starting up. ' +
          'Call no other tool and write no text.',
      ].join('\n\n'),
    },
  ];
}

function failure(err: unknown): ToolOutcome {
  const message = err instanceof Error ? err.message : String(err);
  return { content: `Tool failed: ${message}`, isError: true, note: message };
}
