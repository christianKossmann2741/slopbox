import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSdkMcpServer,
  query,
  tool,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { Settings } from './settings.ts';

/**
 * The second way to run the in-game AI: through Claude Code on this machine,
 * which signs in with the player's Claude plan instead of an API key.
 *
 * The browser does not know the difference. It still asks for one model turn
 * at a time and gets the same stream of events back. What differs is who keeps
 * the conversation: with the API the browser sends the whole history every
 * time; here Claude Code holds it in a long-lived session, and each request
 * only hands over what is new (the player's message, or the results of the
 * tool calls the browser just ran).
 *
 * The game's tools are registered with Claude Code as in-process tools whose
 * handlers do nothing but wait: the real work happens in the browser, and the
 * handler returns whatever the browser reports back.
 */

type Send = (event: Record<string, unknown>) => void;
type ToolResult = { content: ToolResultContent[]; isError?: boolean };
type ToolResultContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
type JsonSchema = { type?: string; description?: string; properties?: Record<string, JsonSchema>; required?: string[]; items?: JsonSchema };

const SERVER_NAME = 'void';
const TOOL_PREFIX = `mcp__${SERVER_NAME}__`;
const MAX_SESSIONS = 3;
const CANCEL_TIMEOUT_MS = 8000;

const INTERRUPTED: ToolResult = { content: [{ type: 'text', text: 'Interrupted by the player.' }], isError: true };

export interface ClaudeCodeProfile {
  /** Folder to pass as the profile; empty for Claude Code's default. */
  dir: string;
  label: string;
}

export interface ClaudeCodeAccount {
  ok: boolean;
  /** Who is signed in, when Claude Code says. Shown only on the player's own settings page. */
  email?: string;
  plan?: string;
  /** Set when Claude Code is using an API key rather than a plan login. */
  apiKey?: boolean;
  error?: string;
}

/** A queue one side fills and the other reads with `for await`. */
class Channel<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private wake: (() => void) | null = null;
  private ended = false;

  push(item: T) {
    this.items.push(item);
    this.wake?.();
  }

  end() {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      while (this.items.length > 0) yield this.items.shift() as T;
      if (this.ended) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }
}

/** The game's tool definitions are JSON Schema; the Agent SDK wants zod. */
function toZod(schema: JsonSchema): z.ZodType {
  let out: z.ZodType;
  if (schema.type === 'string') out = z.string();
  else if (schema.type === 'number') out = z.number();
  else if (schema.type === 'array') out = z.array(schema.items ? toZod(schema.items) : z.unknown());
  else if (schema.type === 'object') out = z.object(toShape(schema));
  else out = z.unknown();
  return schema.description ? out.describe(schema.description) : out;
}

function toShape(schema: JsonSchema): Record<string, z.ZodType> {
  const required = new Set(schema.required ?? []);
  return Object.fromEntries(
    Object.entries(schema.properties ?? {}).map(([key, value]) => [key, required.has(key) ? toZod(value) : toZod(value).optional()]),
  );
}

/** A tool result as the browser sends it (Messages API shape), as Claude Code wants it (MCP shape). */
function toToolResult(block: Anthropic.Beta.BetaToolResultBlockParam): ToolResult {
  const content: ToolResultContent[] = [];
  if (typeof block.content === 'string') {
    content.push({ type: 'text', text: block.content });
  } else {
    for (const part of block.content ?? []) {
      if (part.type === 'text') content.push({ type: 'text', text: part.text });
      else if (part.type === 'image' && part.source.type === 'base64') {
        content.push({ type: 'image', data: part.source.data, mimeType: part.source.media_type });
      }
    }
  }
  if (content.length === 0) content.push({ type: 'text', text: '(no output)' });
  return { content, ...(block.is_error ? { isError: true } : {}) };
}

function settingsKey(settings: Settings) {
  return `${settings.model}|${settings.effort}|${settings.claudeConfigDir}`;
}

/** Folders in the home directory that look like Claude Code profiles. */
export function claudeCodeProfiles(): ClaudeCodeProfile[] {
  const home = os.homedir();
  const profiles: ClaudeCodeProfile[] = [{ dir: '', label: 'Default (~/.claude)' }];
  try {
    for (const name of fs.readdirSync(home).sort()) {
      if (!/^\.claude-[A-Za-z0-9_.-]+$/.test(name)) continue;
      const dir = path.join(home, name);
      // Other tools use similar folder names; a real profile has Claude Code's own config file.
      if (fs.existsSync(path.join(dir, '.claude.json'))) profiles.push({ dir, label: `~/${name}` });
    }
  } catch {
    // An unreadable home folder just means no extra profiles are offered.
  }
  return profiles;
}

/** One Claude Code process holding one conversation. */
class Session {
  closed = false;
  /** A model turn is under way: a message was sent and its final result has not arrived. */
  inTurn = false;
  lastUsed = Date.now();

  private input = new Channel<SDKUserMessage>();
  private query: Query;
  private iterator: AsyncIterator<SDKMessage>;
  /** Results the browser has reported, by tool call id, until the handler collects them. */
  private results = new Map<string, ToolResult>();
  /** Handlers that are waiting for the browser, by tool call id. */
  private waiting = new Map<string, (result: ToolResult) => void>();
  /** Tool calls the model has announced that no handler has claimed yet, in order. */
  private announced: string[] = [];
  private stderr = '';
  /** Resolves when the session is closed, so nothing is left waiting on a process that is gone. */
  private whenClosed: Promise<IteratorResult<SDKMessage>>;
  private markClosed: () => void = () => {};

  constructor(
    readonly key: string,
    settings: Settings,
    systemPrompt: string,
    tools: Anthropic.Beta.BetaTool[],
    cwd: string,
  ) {
    // Claude Code prefers an API key from the environment over its own login,
    // which would quietly bill the key instead of the plan. It also must not
    // inherit the variables of a Claude Code session this server may have
    // been started from. So the child gets neither.
    const env: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (!/^(ANTHROPIC_|CLAUDE)/.test(name)) env[name] = value;
    }
    if (settings.claudeConfigDir) env.CLAUDE_CONFIG_DIR = settings.claudeConfigDir;

    const server = createSdkMcpServer({
      name: SERVER_NAME,
      // Without this the tools would sit behind a search step.
      alwaysLoad: true,
      tools: tools.map((definition) =>
        tool(definition.name, definition.description ?? '', toShape(definition.input_schema as JsonSchema), (_args, extra) =>
          this.awaitBrowser(extra),
        ),
      ),
    });

    const options: Options = {
      model: settings.model,
      effort: settings.effort,
      systemPrompt:
        systemPrompt +
        `\n\nYour tools carry the prefix ${TOOL_PREFIX} here (${TOOL_PREFIX}set_module and so on); they are the tools this prompt calls set_module, edit_module, build_parts and the rest.`,
      // Only the game's own tools: no files, no shell, no web.
      tools: [],
      mcpServers: { [SERVER_NAME]: server },
      allowedTools: tools.map((definition) => TOOL_PREFIX + definition.name),
      strictMcpConfig: true,
      // Nothing from the player's own Claude Code setup (settings, hooks,
      // project instructions) leaks into the game, and game chats stay out of
      // their Claude Code history.
      settingSources: [],
      persistSession: false,
      includePartialMessages: true,
      cwd,
      env,
      stderr: (data) => {
        this.stderr = (this.stderr + data).slice(-2000);
      },
    };
    this.query = query({ prompt: this.input, options });
    this.iterator = this.query[Symbol.asyncIterator]();
    this.whenClosed = new Promise((resolve) => {
      this.markClosed = () => resolve({ done: true, value: undefined });
    });
  }

  async account(): Promise<ClaudeCodeAccount> {
    try {
      const info = await this.query.accountInfo();
      const viaKey = Boolean(info.apiKeySource) && !info.subscriptionType;
      if (!info.email && !info.subscriptionType && !viaKey) {
        return { ok: false, error: 'Claude Code is not signed in for this profile. Run `claude` in a terminal and sign in.' };
      }
      return { ok: true, email: info.email, plan: info.subscriptionType, apiKey: viaKey };
    } catch (err) {
      return { ok: false, error: this.describe(err) };
    }
  }

  /** Hand the player's message to the model. */
  say(content: Anthropic.Beta.BetaContentBlockParam[]) {
    this.inTurn = true;
    this.lastUsed = Date.now();
    this.input.push({
      type: 'user',
      message: { role: 'user', content: content as Anthropic.MessageParam['content'] },
      parent_tool_use_id: null,
    });
  }

  /** The browser ran a tool call; pass its result to whoever is waiting for it. */
  deliver(toolUseId: string, result: ToolResult) {
    const waiter = this.waiting.get(toolUseId);
    if (waiter) {
      this.waiting.delete(toolUseId);
      waiter(result);
    } else {
      this.results.set(toolUseId, result);
    }
  }

  /** What a tool handler does: wait until the browser has reported this call's result. */
  private awaitBrowser(extra: unknown): Promise<ToolResult> {
    const meta = (extra as { _meta?: Record<string, unknown> } | null)?._meta;
    let id = typeof meta?.['claudecode/toolUseId'] === 'string' ? (meta['claudecode/toolUseId'] as string) : null;
    // Older versions do not say which call this is; calls run in the order announced.
    if (id) this.announced = this.announced.filter((other) => other !== id);
    else id = this.announced.shift() ?? null;
    if (!id) return Promise.resolve({ content: [{ type: 'text', text: 'The game lost track of this tool call.' }], isError: true });

    const ready = this.results.get(id);
    if (ready) {
      this.results.delete(id);
      return Promise.resolve(ready);
    }
    return new Promise((resolve) => this.waiting.set(id as string, resolve));
  }

  private releaseWaiters() {
    for (const [id, waiter] of this.waiting) {
      this.waiting.delete(id);
      waiter(INTERRUPTED);
    }
  }

  /**
   * Relay the model's next message to the browser as it streams. Returns when
   * the message is complete and either needs tool results from the browser,
   * or was the last of the turn.
   */
  async pump(send: Send, signal: AbortSignal): Promise<void> {
    const onAbort = () => {
      this.releaseWaiters();
      void this.query.interrupt().catch(() => {});
    };
    signal.addEventListener('abort', onAbort);
    if (signal.aborted) onAbort();

    type Block = { kind: 'text'; text: string } | { kind: 'tool'; id: string; name: string; json: string };
    let blocks = new Map<number, Block>();
    let model = '';
    let stopReason: string | null = null;
    let usage: unknown = null;
    let reported = false;

    try {
      for (;;) {
        const next = await Promise.race([this.iterator.next(), this.whenClosed]);
        if (next.done) {
          this.closed = true;
          if (!reported) send({ type: 'error', message: `Claude Code stopped unexpectedly. ${this.stderr.trim().split('\n').pop() ?? ''}`.trim() });
          return;
        }
        const message = next.value;

        if (message.type === 'stream_event' && message.parent_tool_use_id === null) {
          const event = message.event;
          if (event.type === 'message_start') {
            blocks = new Map();
            model = event.message.model;
            stopReason = null;
          } else if (event.type === 'content_block_start') {
            const block = event.content_block;
            if (block.type === 'tool_use') {
              const name = block.name.startsWith(TOOL_PREFIX) ? block.name.slice(TOOL_PREFIX.length) : block.name;
              blocks.set(event.index, { kind: 'tool', id: block.id, name, json: '' });
              this.announced.push(block.id);
              send({ type: 'tool_start', index: event.index, id: block.id, name });
            } else if (block.type === 'text') {
              blocks.set(event.index, { kind: 'text', text: '' });
            } else if (block.type === 'thinking') {
              send({ type: 'thinking' });
            }
          } else if (event.type === 'content_block_delta') {
            const block = blocks.get(event.index);
            if (event.delta.type === 'text_delta' && block?.kind === 'text') {
              block.text += event.delta.text;
              send({ type: 'text', text: event.delta.text });
            } else if (event.delta.type === 'input_json_delta' && block?.kind === 'tool') {
              block.json += event.delta.partial_json;
              send({ type: 'tool_delta', index: event.index, json: event.delta.partial_json });
            }
          } else if (event.type === 'content_block_stop') {
            if (blocks.get(event.index)?.kind === 'tool') send({ type: 'tool_done', index: event.index });
          } else if (event.type === 'message_delta') {
            stopReason = event.delta.stop_reason ?? stopReason;
            usage = event.usage;
          } else if (event.type === 'message_stop') {
            const content = [...blocks.entries()]
              .sort(([a], [b]) => a - b)
              .map(([, block]) => {
                if (block.kind === 'text') return { type: 'text', text: block.text };
                let input: unknown = {};
                try {
                  input = JSON.parse(block.json || '{}');
                } catch {
                  // The browser answers a malformed call with an error instead of running it.
                }
                return { type: 'tool_use', id: block.id, name: block.name, input };
              })
              .filter((block) => block.type !== 'text' || (block as { text: string }).text !== '');
            reported = true;
            send({
              type: 'message',
              message: { role: 'assistant', content, stop_reason: stopReason, usage, model },
              // The conversation lives in Claude Code, which is now waiting on
              // these tool calls: the browser must report back, not end the turn.
              session: true,
            });
            if (stopReason === 'tool_use') return;
          }
        } else if (message.type === 'assistant' && message.error) {
          const text = message.message.content.map((block) => (block.type === 'text' ? block.text : '')).join(' ').trim();
          reported = true;
          send({ type: 'error', message: text || `Claude Code reported an error (${message.error}).` });
        } else if (message.type === 'result') {
          this.inTurn = false;
          if (!reported && !signal.aborted) {
            const detail = message.subtype === 'success' ? message.result : message.subtype.replace(/_/g, ' ');
            send({ type: 'error', message: `Claude Code ended the turn without an answer${detail ? `: ${detail}` : '.'}` });
          }
          return;
        }
      }
    } catch (err) {
      this.closed = true;
      send({ type: 'error', message: this.describe(err) });
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Abandon a turn the browser walked away from (the player pressed stop), so
   * the next message starts clean. Returns false if the session did not
   * settle and had to be closed.
   */
  async cancelTurn(): Promise<boolean> {
    this.releaseWaiters();
    this.results.clear();
    this.announced = [];
    const settled = (async () => {
      await this.query.interrupt().catch(() => {});
      for (;;) {
        const next = await this.iterator.next();
        if (next.done) return false;
        if (next.value.type === 'result') return true;
      }
    })();
    const ok = await Promise.race([settled, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), CANCEL_TIMEOUT_MS))]).catch(
      () => false,
    );
    if (ok) this.inTurn = false;
    else this.close();
    return ok;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.markClosed();
    this.releaseWaiters();
    this.input.end();
    try {
      this.query.close();
    } catch {
      // Already gone.
    }
  }

  private describe(err: unknown): string {
    const text = err instanceof Error ? err.message : String(err);
    const hint = this.stderr.trim().split('\n').pop();
    return `Claude Code failed: ${text}${hint ? ` (${hint.slice(0, 200)})` : ''}`;
  }
}

export class ClaudeCodeBackend {
  private sessions = new Map<string, Session>();
  /** A started, unused session, so a new conversation does not wait for Claude Code to start up. */
  private spare: Session | null = null;
  private cwd = path.join(os.tmpdir(), 'void-game-claude-code');

  constructor(
    private systemPrompt: string,
    private tools: Anthropic.Beta.BetaTool[],
  ) {}

  private create(settings: Settings): Session {
    fs.mkdirSync(this.cwd, { recursive: true });
    return new Session(settingsKey(settings), settings, this.systemPrompt, this.tools, this.cwd);
  }

  /** Have a session ready for these settings. Costs nothing until it is used. */
  warm(settings: Settings) {
    const key = settingsKey(settings);
    if (this.spare && (this.spare.closed || this.spare.key !== key)) {
      this.spare.close();
      this.spare = null;
    }
    this.spare ??= this.create(settings);
  }

  private take(settings: Settings): Session {
    this.warm(settings);
    const session = this.spare as Session;
    this.spare = null;
    this.warm(settings);
    return session;
  }

  /** Who Claude Code is signed in as, for the settings page. */
  account(settings: Settings): Promise<ClaudeCodeAccount> {
    this.warm(settings);
    return (this.spare as Session).account();
  }

  /**
   * One model turn for one conversation. `messages` is the browser's whole
   * history, but only its last entry matters here: either the player's new
   * message, or the results of the tool calls from the previous turn.
   */
  async turn(conversation: string, messages: Anthropic.Beta.BetaMessageParam[], settings: Settings, send: Send, signal: AbortSignal) {
    const last = messages[messages.length - 1];
    const blocks: Anthropic.Beta.BetaContentBlockParam[] =
      typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : (last.content ?? []);
    const results = blocks.filter((block) => block.type === 'tool_result');
    const said = blocks.filter((block) => block.type !== 'tool_result');
    let session = this.sessions.get(conversation);

    if (said.length > 0) {
      const stale = !session || session.closed || session.key !== settingsKey(settings) || messages.length === 1;
      if (!stale && session?.inTurn && !(await session.cancelTurn())) session = undefined;
      if (stale || !session) {
        session?.close();
        session = this.take(settings);
        this.sessions.set(conversation, session);
        this.prune(conversation);
      }
      session.say(said);
    } else {
      if (!session || session.closed) {
        send({ type: 'error', message: 'The Claude Code session for this conversation has ended (the game server restarted?). Ask again.' });
        return;
      }
      for (const block of results) session.deliver(block.tool_use_id, toToolResult(block));
    }
    await session.pump(send, signal);
    if (session.closed) this.sessions.delete(conversation);
  }

  /** Keep only the most recently used conversations alive; each one is a process. */
  private prune(keep: string) {
    const others = [...this.sessions.entries()].filter(([id]) => id !== keep).sort(([, a], [, b]) => b.lastUsed - a.lastUsed);
    for (const [id, session] of others.slice(MAX_SESSIONS - 1)) {
      session.close();
      this.sessions.delete(id);
    }
  }

  /** Time one small request, for the speed test. */
  async probe(settings: Settings, prompt: string) {
    const session = this.take(settings);
    const started = performance.now();
    let first: number | null = null;
    let firstText: number | null = null;
    let outputTokens = 0;
    let model = settings.model;
    let error: string | null = null;
    try {
      session.say([{ type: 'text', text: prompt }]);
      await session.pump((event) => {
        if (event.type === 'error') error = String(event.message);
        if (event.type === 'text' || event.type === 'tool_start' || event.type === 'thinking') first ??= performance.now();
        if (event.type === 'text') firstText ??= performance.now();
        if (event.type === 'message') {
          const message = event.message as { model?: string; usage?: { output_tokens?: number } };
          model = message.model || model;
          outputTokens = message.usage?.output_tokens ?? 0;
        }
      }, new AbortController().signal);
    } finally {
      session.close();
    }
    if (error) throw new Error(error);
    const finished = performance.now();
    const writing = (finished - (first ?? started)) / 1000;
    return {
      model,
      fast: false,
      firstTokenMs: Math.round((first ?? finished) - started),
      firstTextMs: firstText === null ? null : Math.round(firstText - started),
      totalMs: Math.round(finished - started),
      outputTokens,
      tokensPerSecond: writing > 0 ? Math.round(outputTokens / writing) : null,
    };
  }

  closeAll() {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.spare?.close();
    this.spare = null;
  }
}
