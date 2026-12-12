import { Ajv2020 } from 'ajv/dist/2020.js';
import { Ajv2019 } from 'ajv/dist/2019.js';
import { Ajv } from 'ajv';
import type { ValidateFunction } from 'ajv';
import type { ConfigObject } from '../config/decoder.ts';
import type { AgentTools, AgentToolResult } from '../agent/runner.ts';

function decimal(value: number): [bigint, bigint] {
  const [mantissa, exponent = '0'] = String(value).toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const scale = fraction.length - Number(exponent);
  const numerator = BigInt(whole + fraction);
  return scale >= 0 ? [numerator, 10n ** BigInt(scale)] : [numerator * 10n ** BigInt(-scale), 1n];
}
function exactMultiple(value: number, divisor: number): boolean {
  const [a, b] = decimal(value), [c, d] = decimal(divisor);
  return (a * d) % (b * c) === 0n;
}
const validators = new Map<string, ValidateFunction>();
function compiler(schema: ConfigObject | boolean): ValidateFunction {
  const key = JSON.stringify(schema);
  const cached = validators.get(key);
  if (cached) { validators.delete(key); validators.set(key, cached); return cached; }
  const dialect = typeof schema === 'object' ? schema.$schema : undefined;
  const options = { allErrors: true, strict: false, strictNumbers: true, validateFormats: false, ownProperties: true, unicodeRegExp: true, coerceTypes: false, useDefaults: false, removeAdditional: false };
  const ajv = dialect === 'http://json-schema.org/draft-07/schema#' ? new Ajv(options) : dialect === 'https://json-schema.org/draft/2019-09/schema' ? new Ajv2019(options) : new Ajv2020(options);
  ajv.removeKeyword('multipleOf');
  ajv.addKeyword({ keyword: 'multipleOf', type: 'number', schemaType: 'number', metaSchema: { type: 'number', exclusiveMinimum: 0 }, validate: (divisor: number, value: number) => Number.isFinite(value) && exactMultiple(value, divisor) });
  const result = ajv.compile(schema);
  if ('$async' in result && result.$async) throw new TypeError('Asynchronous tool schemas are not supported');
  validators.set(key, result);
  if (validators.size > 128) validators.delete(validators.keys().next().value!);
  return result;
}
export function validateToolArguments(value: unknown, schema: ConfigObject | boolean): readonly string[] {
  try {
    const validate = compiler(schema);
    if (validate(value)) return [];
    return (validate.errors ?? []).map(error => `${error.instancePath.replace(/^\//, '').replaceAll('/', '.') || 'parameters'}: ${error.message}`);
  } catch (error) { return [`Invalid tool schema: ${(error as Error).message}`]; }
}
export interface RuntimeTool {
  name: string;
  description: string;
  parameters: ConfigObject;
  concurrencySafe?: boolean;
  execute(args: ConfigObject, signal: AbortSignal): Promise<AgentToolResult>;
  close?(): Promise<void>;
}
export class ToolRegistry implements AgentTools {
  readonly #tools = new Map<string, RuntimeTool>();
  readonly #active = new Set<Promise<AgentToolResult>>();
  readonly #closing = new AbortController();
  #closed = false;
  constructor(tools: readonly RuntimeTool[] = []) { for (const tool of tools) this.register(tool); }
  register(tool: RuntimeTool): void {
    if (this.#closed) throw new Error('Tool registry is closed');
    if (!/^[A-Za-z0-9_-]+$/.test(tool.name) || this.#tools.has(tool.name)) throw new Error(`Invalid or duplicate tool name: ${tool.name}`);
    this.#tools.set(tool.name, { name: tool.name, description: tool.description, concurrencySafe: tool.concurrencySafe, parameters: structuredClone(tool.parameters), execute: tool.execute.bind(tool), close: tool.close?.bind(tool) });
  }
  get definitions(): readonly ConfigObject[] {
    return [...this.#tools.values()].map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: structuredClone(tool.parameters) } }));
  }
  concurrencySafe = (name: string): boolean => this.#tools.get(name)?.concurrencySafe ?? false;
  validate(name: string, args: ConfigObject): readonly string[] {
    const tool = this.#tools.get(name);
    if (!tool) return [`Unknown tool: ${name}`];
    if (!args || typeof args !== 'object' || Array.isArray(args)) return ['parameters must be an object'];
    if (tool.parameters.type !== undefined && tool.parameters.type !== 'object') return ['Invalid tool schema: parameters root must be object'];
    return validateToolArguments(args, tool.parameters);
  }
  execute(name: string, args: ConfigObject, signal: AbortSignal): Promise<AgentToolResult> {
    const work = this.#execute(name, args, AbortSignal.any([signal, this.#closing.signal]));
    this.#active.add(work);
    void work.then(() => this.#active.delete(work), () => this.#active.delete(work));
    return work;
  }
  async #execute(name: string, args: ConfigObject, signal: AbortSignal): Promise<AgentToolResult> {
    signal.throwIfAborted();
    if (this.#closed) throw new Error('Tool registry is closed');
    const errors = this.validate(name, args);
    if (errors.length) return { status: 'error', content: errors.join('\n') };
    try { const result = await this.#tools.get(name)!.execute(structuredClone(args), signal); signal.throwIfAborted(); return result; }
    catch (error) { signal.throwIfAborted(); return { status: 'error', content: `Error: ${(error as Error).message}` }; }
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#closing.abort(new Error('Tool registry closed'));
    const results = await Promise.allSettled([...this.#tools.values()].map(tool => tool.close?.()));
    await Promise.allSettled([...this.#active]);
    const failed = results.find(item => item.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }
}
