import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ConfigObject } from '../config/decoder.ts';
import { DreamFiles } from './dream-files.ts';
import type { DreamChange, DreamRevision } from './dream-files.ts';
import { DreamHistory } from './dream-history.ts';
import { AgentRunner } from './runner.ts';
import type { AgentRuntime } from './loop.ts';
import { patchFileText } from '../tools/patch.ts';
import { ToolRegistry } from '../tools/registry.ts';

const sourceTemplate = new URL('../../resources/templates/agent/dream.md', import.meta.url);
const skillTemplate = new URL('../../resources/skills/skill-creator/SKILL.md', import.meta.url);
const historyPath = 'memory/history.jsonl';
const ok = (content: string) => ({ status: 'ok' as const, content });
const schema = (properties: ConfigObject, required: string[]): ConfigObject => ({ type: 'object', properties, required, additionalProperties: false });
const shortText = { type: 'string', maxLength: 64_000 };
const path = { type: 'string', minLength: 1, maxLength: 512 };
const page = { type: 'integer', minimum: 1 };

export type DreamResult = Readonly<{ hadInput: boolean; changed: boolean; revision?: DreamRevision; incomplete?: string }>;
type DreamOptions = {
  workspace: string; stateRoot: string;
  write: (path: string) => Promise<void>; storage: (path: string) => Promise<void>;
  context: (readMemory: (path: string) => Promise<string | null>) => Promise<string>;
  model: () => Promise<{ runtime: AgentRuntime; maxIterations: number }>;
};

/** Owns Dream writes, private versions, and the journal cursor within one pilot workspace. */
export class Dream {
  readonly #options: DreamOptions;
  readonly #files: DreamFiles;
  readonly #closed = new AbortController();
  readonly #active = new Set<Promise<unknown>>();
  constructor(options: DreamOptions) { this.#options = options; this.#files = new DreamFiles(options); }

  #locked<T>(operation: (signal: AbortSignal) => Promise<T>, external?: AbortSignal): Promise<T> {
    const signal = external ? AbortSignal.any([external, this.#closed.signal]) : this.#closed.signal;
    const task = this.#files.locked(() => operation(signal), signal);
    this.#active.add(task);
    void task.finally(() => this.#active.delete(task)).catch(() => {});
    return task;
  }
  recover(): Promise<void> { return this.#locked(async () => {}); }
  async defaultPrompt(): Promise<string> {
    return (await readFile(sourceTemplate, 'utf8')).trim().replace('{{ skill_creator_path }}', 'builtin:skill-creator');
  }
  async hasPrompt(): Promise<boolean> { return Boolean((await this.#files.prompt())?.trim()); }
  initializePrompt(signal?: AbortSignal): Promise<boolean> { return this.#locked(async active => this.#files.initializePrompt(await this.defaultPrompt(), active), signal); }
  revisions(): Promise<readonly DreamRevision[]> { return this.#locked(async () => this.#files.revisions()); }
  restore(id: string, signal?: AbortSignal): Promise<DreamRevision | undefined> { return this.#locked(async () => this.#files.restore(id), signal); }

  coordinateFileWrite<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return this.#files.withPublication(operation, signal);
  }

  run(operation: 'manual' | 'scheduled', signal?: AbortSignal): Promise<DreamResult> {
    return this.#locked(active => this.#run(operation, active), signal);
  }
  async #run(operation: 'manual' | 'scheduled', signal: AbortSignal): Promise<DreamResult> {
    const historyOptions = { ...this.#options, authorize: this.#options.write };
    const cursor = await this.#files.cursor();
    const history = await DreamHistory.capture(historyOptions, cursor, signal);
    if (!history) return { hadInput: false, changed: false };
    const staged = new Map<string, DreamChange>();
    const originals = new Map<string, DreamChange>();
    const tools = this.#tools(history, staged, originals);
    let revision: DreamRevision | undefined;
    try {
      const override = (await this.#files.prompt())?.trim(), prompt = override ? [...override].slice(0, 32_000).join('') : await this.defaultPrompt();
      const { runtime, maxIterations } = await this.#options.model();
      const context = await this.#options.context(async path => (await this.#original(path, originals)).after);
      const toolIds = new Set<string>();
      const model: AgentRuntime['model'] = { chatStream: async (request, callbacks, active) => {
        const response = await runtime.model.chatStream(request, callbacks, active);
        active?.throwIfAborted();
        if (response.finish_reason !== 'error') history.confirm(request.messages);
        let remapped = false;
        const tool_calls = response.tool_calls.map(call => {
          let id = call.id;
          if (toolIds.has(id.split('|')[0])) { id = 'dream-' + randomUUID(); remapped = true; }
          toolIds.add(id.split('|')[0]);
          return id === call.id ? call : { ...call, id };
        });
        return remapped ? { ...response, tool_calls, providerState: undefined } : response;
      } };
      const run = await new AgentRunner().run({
        model, modelName: runtime.modelName, tools, maxIterations,
        maxTokens: runtime.maxTokens, temperature: runtime.temperature, contextWindowTokens: runtime.contextWindowTokens, reasoningEffort: runtime.reasoningEffort,
        maxToolResultChars: 12_000, finalizeOnMaxIterations: false, sessionKey: 'dream:' + randomUUID(), providerStateEnabled: runtime.providerStateEnabled,
        initialMessages: [...(context ? [{ role: 'system', content: context }] : []), { role: 'user', content: `${prompt}\n\n## Conversation History\n${history.records} records with ${history.since} < cursor <= ${history.last}. Read all ${history.pageCount} pages of ${historyPath} in order using read_file with page numbers 1 through ${history.pageCount}. Later records belong to a future run.` }],
      }, signal);
      if (run.stop_reason !== 'completed' || !history.complete) return { hadInput: true, changed: false, incomplete: !history.complete ? 'The full history range was not read.' : 'The model did not complete the run.' };
      signal.throwIfAborted();
      revision = await this.#files.commit(history.last, [...staged.values()].filter(change => change.before !== change.after), operation, signal);
    } finally { await tools.close(); await history.close(); }
    await DreamHistory.compact(historyOptions, history.last, signal);
    return { hadInput: true, changed: revision !== undefined, ...(revision ? { revision } : {}) };
  }

  async #original(path: string, originals: Map<string, DreamChange>): Promise<DreamChange> {
    if (!originals.has(path)) {
      const prior = await this.#files.withPublication(() => this.#files.read(path));
      originals.set(path, { path, before: prior, after: prior });
    }
    return originals.get(path)!;
  }
  #tools(history: DreamHistory, staged: Map<string, DreamChange>, originals: Map<string, DreamChange>): ToolRegistry {
    const read = (name: string, changes = staged) => changes.get(name) ?? this.#original(name, originals);
    const stage = (changes: Map<string, DreamChange>, change: DreamChange, text: string) => {
      if (!changes.has(change.path) && changes.size >= 32) throw new Error('Dream can edit at most 32 files in one run');
      if (Buffer.byteLength(text) > 64_000 || /[\u0000\uD800-\uDFFF]/u.test(text)) throw new Error('Dream file content exceeds its UTF-8 text scope');
      changes.set(change.path, { ...change, after: text });
    };
    return new ToolRegistry([
      { name: 'read_file', description: 'Read a page of the fixed conversation history or a UTF-8 memory or skill file. Pages start at 1.',
        parameters: schema({ path, page }, ['path']), execute: async (args, signal) => {
          const name = String(args.path), index = Number(args.page ?? 1);
          if (name === historyPath) return ok(await history.page(index, signal));
          const source = name === 'builtin:skill-creator' ? await readFile(skillTemplate, 'utf8') : (await read(name)).after;
          if (source === null) return ok('File does not exist.');
          const characters = [...source], start = (index - 1) * 4800;
          if (start > characters.length) throw new Error('File page is outside its content');
          return ok(`Page ${index}/${Math.max(1, Math.ceil(characters.length / 4800))}.\n${characters.slice(start, start + 4800).join('')}`);
        },
      },
      { name: 'write_file', description: 'Stage UTF-8 text in an owned memory or skills file. Changes publish after successful Dream completion.',
        parameters: schema({ path, content: shortText }, ['path', 'content']), execute: async args => {
          const change = await read(String(args.path));
          stage(staged, change, String(args.content));
          return ok('Staged ' + change.path);
        },
      },
      { name: 'edit_file', description: 'Stage an exact unambiguous replacement in an owned memory or skills file.',
        parameters: schema({ path, old_text: shortText, new_text: shortText }, ['path', 'old_text', 'new_text']), execute: async args => {
          const change = await read(String(args.path));
          if (change.after === null) throw new Error('File does not exist');
          stage(staged, change, patchFileText(change.after, { ...args, action: 'replace' }, change.path));
          return ok('Staged ' + change.path);
        },
      },
      { name: 'apply_patch', description: 'Stage ordered exact replacements and append edits across owned memory and skills files.',
        parameters: schema({ edits: { type: 'array', minItems: 1, maxItems: 20, items: schema({ path, action: { enum: ['replace', 'add'] }, old_text: shortText, new_text: shortText }, ['path', 'action', 'new_text']) }, dry_run: { type: 'boolean' } }, ['edits']),
        execute: async (args, signal) => {
          const updates = new Map(staged);
          for (const edit of args.edits as ConfigObject[]) {
            signal.throwIfAborted();
            const change = await read(String(edit.path), updates);
            if (change.after === null && edit.action === 'replace') throw new Error('File does not exist');
            stage(updates, change, patchFileText(change.after ?? '', edit, change.path));
          }
          if (!args.dry_run) for (const [name, change] of updates) staged.set(name, change);
          return ok(args.dry_run ? 'Patch validated.' : 'Patch staged.');
        },
      },
    ]);
  }
  async close(): Promise<void> {
    this.#closed.abort(new Error('Dream is closing'));
    await Promise.allSettled([...this.#active]);
  }
}
