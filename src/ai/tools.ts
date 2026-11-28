import type Anthropic from '@anthropic-ai/sdk';
import * as THREE from 'three';
import type { Engine } from '../engine/engine';
import type { ModuleRecord } from '../engine/modules';
import * as store from '../api';

type ResultContent = Anthropic.Beta.BetaToolResultBlockParam['content'];

export interface ToolOutcome {
  content: ResultContent;
  isError?: boolean;
  /** Short line for the chat log, e.g. the module's summary. */
  note?: string;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** How long a freshly loaded module runs before we report back, to catch errors in its first frames. */
const SETTLE_MS = 350;
const MAX_RESULT_CHARS = 6000;

const fail = (message: string): ToolOutcome => ({ content: message, isError: true, note: message });

/**
 * Tool inputs stream in unvalidated (eager input streaming), so a cut-off or
 * malformed call can arrive as a partial object. Each tool checks its own
 * input and answers with this error rather than acting on half an input.
 */
function invalidInput(input: unknown): ToolOutcome {
  return {
    content: JSON.stringify({ INVALID_JSON: JSON.stringify(input ?? null).slice(0, 2000) }),
    isError: true,
    note: 'the tool call arrived malformed',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isVec3(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === 'number' && Number.isFinite(n));
}

const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

/** Load a module into the live game, and save it once it is known to start cleanly. */
async function applyModule(engine: Engine, record: ModuleRecord): Promise<ToolOutcome> {
  const result = await engine.modules.load(record);
  if (!result.ok) {
    const kept = result.keptPrevious ? ' The previous version of this module is still running.' : '';
    return { content: `Failed to load: ${result.error}.${kept}`, isError: true, note: result.error };
  }
  await store.saveModule(record);
  await settle();
  const errors = engine.modules.takeErrors(record.id).flatMap((e) => e.errors);
  if (errors.length > 0) {
    return {
      content: `Loaded and saved, but it raised errors while running:\n- ${errors.join('\n- ')}`,
      isError: true,
      note: errors[0],
    };
  }
  return { content: 'Loaded.', note: record.summary };
}

/** Turn anything a snippet returns into bounded, JSON-friendly data. */
function toPlain(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : String(value);
  if (typeof value === 'string') return value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'function') return '[function]';
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  const v = value as Record<string, any>;
  if (v.isVector3 || v.isEuler) return [v.x, v.y, v.z].map((n) => toPlain(n));
  if (v.isVector2) return [v.x, v.y].map((n) => toPlain(n));
  if (v.isQuaternion || v.isVector4) return [v.x, v.y, v.z, v.w].map((n) => toPlain(n));
  if (v.isColor) return `#${v.getHexString()}`;
  if (depth >= 4) return Array.isArray(value) ? `[array of ${value.length}]` : '[object]';
  if (v.isObject3D) {
    return {
      type: v.type,
      name: v.name || undefined,
      position: toPlain(v.position, depth + 1, seen),
      visible: v.visible,
      children: v.children.length,
    };
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 50).map((item) => toPlain(item, depth + 1, seen));
    if (value.length > 50) items.push(`… ${value.length - 50} more`);
    return items;
  }
  if (value instanceof Map) return toPlain(Object.fromEntries(value), depth, seen);
  if (value instanceof Set) return toPlain([...value], depth, seen);
  if (ArrayBuffer.isView(value)) return `[${value.constructor.name} of ${(value as unknown as ArrayLike<number>).length}]`;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(v).slice(0, 40)) out[key] = toPlain(v[key], depth + 1, seen);
  return out;
}

export async function executeTool(engine: Engine, name: string, input: unknown): Promise<ToolOutcome> {
  if (!isRecord(input)) return invalidInput(input);

  switch (name) {
    case 'set_module': {
      const { id, summary, code } = input;
      if (typeof id !== 'string' || typeof summary !== 'string' || typeof code !== 'string') return invalidInput(input);
      if (!ID_PATTERN.test(id)) return fail(`Invalid module id "${id}": use lowercase letters, digits and dashes.`);
      return applyModule(engine, { id, summary, code });
    }

    case 'edit_module': {
      const { id, find, replace, summary } = input;
      if (typeof id !== 'string' || typeof find !== 'string' || typeof replace !== 'string') return invalidInput(input);
      const current = engine.modules.get(id);
      if (!current) return fail(`No module named "${id}".`);
      if (find === '') return fail('`find` is empty.');
      const occurrences = current.code.split(find).length - 1;
      if (occurrences === 0) {
        return fail('`find` does not occur in the module. Read the module and match its text exactly, including whitespace.');
      }
      if (occurrences > 1) {
        return fail(`\`find\` occurs ${occurrences} times. Include more surrounding text so it matches exactly one place.`);
      }
      return applyModule(engine, {
        id,
        summary: typeof summary === 'string' && summary ? summary : current.summary,
        // A function replacement keeps `$&`-style patterns in the new text literal.
        code: current.code.replace(find, () => replace),
      });
    }

    case 'read_module': {
      const { id } = input;
      if (typeof id !== 'string') return invalidInput(input);
      const current = engine.modules.get(id);
      return current ? { content: current.code } : fail(`No module named "${id}".`);
    }

    case 'remove_module': {
      const { id } = input;
      if (typeof id !== 'string') return invalidInput(input);
      if (!engine.modules.unload(id)) return fail(`No module named "${id}".`);
      await store.deleteModule(id);
      return { content: 'Removed.' };
    }

    case 'run_js': {
      const { code } = input;
      if (typeof code !== 'string') return invalidInput(input);
      try {
        const value = await engine.modules.evaluate(code);
        const text = value === undefined ? 'undefined' : JSON.stringify(toPlain(value), null, 1);
        return { content: text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n… (truncated)` : text };
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    }

    case 'look': {
      const { from, at } = input;
      if ((from !== undefined || at !== undefined) && !(isVec3(from) && isVec3(at))) {
        return fail('`from` and `at` must both be given, each as [x, y, z].');
      }
      const data = engine.screenshot(
        isVec3(from) && isVec3(at) ? { from: new THREE.Vector3(...from), at: new THREE.Vector3(...at) } : undefined,
      );
      return {
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
          { type: 'text', text: from ? 'View from the requested position.' : "The player's current view." },
        ],
      };
    }

    default:
      return fail(`Unknown tool "${name}".`);
  }
}
