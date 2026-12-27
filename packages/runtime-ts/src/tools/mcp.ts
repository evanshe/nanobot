import { createHash, randomUUID } from 'node:crypto';
import type { Agent } from 'node:http';
import type { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { ProcessSupervisor } from '../execution/processes.ts';
import type { HttpGetResult } from '../execution/http.ts';
import { ScopedHttpClient } from '../execution/http.ts';
import { OutboundNetworkPolicy } from '../security/network.ts';
import type { RuntimeTool } from './registry.ts';

function wrappedToolName(server: string, tool: string): string {
  const name = `mcp_${server}_${tool}`.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_');
  return name.length <= 64 ? name : `${name.slice(0, 55)}_${createHash('sha1').update(name).digest('hex').slice(0, 8)}`;
}
export class McpResponseLostError extends Error {
  constructor(cause: unknown) { super(`MCP response lost (${cause instanceof Error ? cause.name : 'transport failure'})`, { cause }); }
}
const record = (value: unknown): value is ConfigObject => value !== null && typeof value === 'object' && !Array.isArray(value);
export interface McpTransport {
  readonly ended?: AbortSignal;
  request(method: string, params: ConfigObject, signal?: AbortSignal): Promise<ConfigObject>;
  notify(method: string, params: ConfigObject, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
export class McpStdioTransport implements McpTransport {
  readonly #owner = new ProcessSupervisor();
  readonly #lifetime = new AbortController();
  get ended(): AbortSignal { return this.#lifetime.signal; }
  readonly #pending = new Map<string, { resolve: (result: ConfigObject) => void; reject: (error: unknown) => void }>();
  readonly #completion: Promise<unknown>;
  readonly #decoder = new StringDecoder('utf8');
  readonly #timeoutMs: number;
  #stdin!: Writable;
  #buffer = '';
  #closed = false;
  constructor(argv: readonly string[], options: { cwd: string; environment?: NodeJS.ProcessEnv; maxBytes?: number; timeoutMs?: number }) {
    this.#timeoutMs = options.timeoutMs ?? 30000;
    // Environment is explicit, never the gateway's full secret-bearing environment.
    const env = options.environment ?? { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG };
    this.#completion = this.#owner.run(argv, { cwd: options.cwd, env, maxOutputBytes: options.maxBytes ?? 64 * 1024 * 1024, retainOutput: false, keepStdinOpen: true, onStart: stdin => { this.#stdin = stdin; }, onStdout: data => this.#receive(data) });
    void this.#completion.then(() => this.#fail(new Error('MCP process exited')), error => this.#fail(error));
  }
  #fail(error: unknown): void { this.#closed = true; this.#lifetime.abort(error); for (const pending of this.#pending.values()) pending.reject(new McpResponseLostError(error)); this.#pending.clear(); }
  #receive(data: Buffer): void {
    this.#buffer += this.#decoder.write(data);
    if (Buffer.byteLength(this.#buffer) > 8 * 1024 * 1024) throw new Error('MCP message exceeds byte budget');
    for (let newline; (newline = this.#buffer.indexOf('\n')) >= 0;) {
      const line = this.#buffer.slice(0, newline).replace(/\r$/, ''); this.#buffer = this.#buffer.slice(newline + 1);
      if (!line) continue;
      const message: unknown = JSON.parse(line);
      if (!record(message) || message.jsonrpc !== '2.0') throw new Error('Invalid MCP JSON-RPC frame');
      if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
        const pending = this.#pending.get(String(message.id)); if (!pending) continue;
        this.#pending.delete(String(message.id));
        if (message.error !== undefined) pending.reject(new Error(`MCP error: ${JSON.stringify(message.error)}`));
        else if (!record(message.result)) pending.reject(new Error('Invalid MCP result'));
        else pending.resolve(message.result);
      } else if (message.id !== undefined) {
        // No client-side sampling/elicitation/root capabilities are advertised.
        this.#send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not supported' } });
      }
    }
  }
  #send(message: ConfigObject): void {
    if (this.#closed || !this.#stdin || this.#stdin.destroyed) throw new Error('MCP transport is closed');
    if (this.#stdin.writableLength > 8 * 1024 * 1024) throw new Error('MCP stdin exceeds byte budget');
    this.#stdin.write(JSON.stringify(message) + '\n');
  }
  request(method: string, params: ConfigObject, signal?: AbortSignal): Promise<ConfigObject> {
    signal = AbortSignal.any([AbortSignal.timeout(this.#timeoutMs), ...(signal ? [signal] : [])]);
    signal.throwIfAborted();
    if (this.#pending.size >= 1000) return Promise.reject(new Error('MCP pending request budget exceeded'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.#pending.delete(id);
        try { this.#send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Caller cancelled' } }); } catch { /* closed owner already settles requests */ }
        reject(signal!.reason);
      };
      const cleanup = () => signal?.removeEventListener('abort', abort);
      this.#pending.set(id, { resolve: result => { cleanup(); resolve(result); }, reject: error => { cleanup(); reject(error); } });
      signal?.addEventListener('abort', abort, { once: true });
      try { this.#send({ jsonrpc: '2.0', id, method, params }); if (signal?.aborted) abort(); }
      catch (error) { this.#pending.delete(id); cleanup(); reject(error); }
    });
  }
  async notify(method: string, params: ConfigObject, signal?: AbortSignal): Promise<void> { signal?.throwIfAborted(); this.#send({ jsonrpc: '2.0', method, params }); }
  async close(): Promise<void> { this.#fail(new Error('MCP transport closed')); await this.#owner.close(); await Promise.allSettled([this.#completion]); }
}
export class McpHttpTransport implements McpTransport {
  readonly #client: ScopedHttpClient;
  readonly #url: string;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #timeoutMs?: number;
  readonly #allowLoopback: boolean;
  readonly #agent?: (url: URL) => Agent;
  readonly #authorization?: (signal?: AbortSignal) => Promise<string>;
  readonly #policy: OutboundNetworkPolicy;
  #closed = false;
  #closing: Promise<void> | undefined;
  #session: string | undefined;
  #protocol: string | undefined;
  constructor(url: string, options: { policy?: OutboundNetworkPolicy; headers?: Readonly<Record<string, string>>; timeoutMs?: number; allowLoopback?: boolean; agent?: (url: URL) => Agent; authorization?: (signal?: AbortSignal) => Promise<string> } = {}) {
    this.#url = url; this.#policy = options.policy ?? new OutboundNetworkPolicy(); this.#agent = options.agent; this.#authorization = options.authorization; this.#client = new ScopedHttpClient(this.#policy, this.#agent); this.#headers = { ...options.headers }; this.#timeoutMs = options.timeoutMs; this.#allowLoopback = options.allowLoopback === true;
  }
  async #send(method: string, params: ConfigObject, id?: string, signal?: AbortSignal): Promise<ConfigObject> {
    if (this.#closed) throw new Error('MCP transport is closed');
    const headers: Record<string, string> = { ...this.#headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (this.#authorization) headers.authorization = await this.#authorization(signal);
    if (this.#session) headers['mcp-session-id'] = this.#session;
    if (this.#protocol) headers['mcp-protocol-version'] = this.#protocol;
    const decoder = new StringDecoder('utf8'); let line = '', skipLf = false, firstText = true, message: ConfigObject | undefined;
    let dataLines: string[] = [];
    let response: HttpGetResult;
    try { response = await this.#client.request(this.#url, {
      method: 'POST', headers, signal, allowLoopback: this.#allowLoopback, timeoutMs: this.#timeoutMs, body: JSON.stringify({ jsonrpc: '2.0', ...(id ? { id } : {}), method, params }),
      stopWhen: chunk => {
        let text = decoder.write(chunk);
        if (firstText && text) { firstText = false; text = text.replace(/^\uFEFF/, ''); }
        for (const char of text) {
          if (skipLf) { skipLf = false; if (char === '\n') continue; }
          if (char !== '\r' && char !== '\n') { line += char; continue; }
          skipLf = char === '\r';
          if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
          if (line === '' && dataLines.length) {
            const value: unknown = JSON.parse(dataLines.join('\n')); dataLines = [];
            if (record(value) && value.id === id && (value.result !== undefined || value.error !== undefined)) { message = value; return true; }
          }
          line = '';
        }
        return false;
      },
    });
    } catch (error) {
      if (method === 'tools/call' && error instanceof Error && 'code' in error && typeof error.code === 'string' && /^(?:E[A-Z0-9_]+|ABORT_ERR)$/.test(error.code)) throw new McpResponseLostError(error);
      throw error;
    }
    if (response.status >= 300) throw new Error(`MCP HTTP ${response.status}; redirects are not forwarded`);
    const session = response.headers['mcp-session-id']; if (typeof session === 'string') this.#session = session;
    if (!id) return {};
    const value: unknown = message ?? JSON.parse(response.body.toString());
    if (!record(value) || value.jsonrpc !== '2.0' || value.id !== id) throw new Error('Invalid MCP response');
    if (value.error !== undefined) throw new Error(`MCP error: ${JSON.stringify(value.error)}`);
    if (!record(value.result)) throw new Error('Invalid MCP result');
    if (method === 'initialize' && typeof value.result.protocolVersion === 'string') this.#protocol = value.result.protocolVersion;
    return value.result;
  }
  request(method: string, params: ConfigObject, signal?: AbortSignal): Promise<ConfigObject> { return this.#send(method, params, randomUUID(), signal); }
  async notify(method: string, params: ConfigObject, signal?: AbortSignal): Promise<void> { await this.#send(method, params, undefined, signal); }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true; this.#client.close();
    this.#closing = (async () => {
      if (!this.#session) return;
      const cleanup = new ScopedHttpClient(this.#policy, this.#agent);
      try {
        const authorization = this.#authorization ? await this.#authorization(AbortSignal.timeout(2000)) : undefined;
        await cleanup.request(this.#url, { method: 'DELETE', allowLoopback: this.#allowLoopback, headers: { ...this.#headers, ...(authorization ? { authorization } : {}), 'mcp-session-id': this.#session, ...(this.#protocol ? { 'mcp-protocol-version': this.#protocol } : {}) }, maxBytes: 4096, timeoutMs: 2000 }); }
      catch { /* Remote session deletion is best effort after local ownership settles. */ }
      finally { cleanup.close(); }
    })();
    return this.#closing;
  }
}
export type McpListedTool = RuntimeTool & { remoteName: string; feature: 'tool' | 'resource' | 'prompt' };

async function mcpList(transport: McpTransport, method: string, field: string, signal?: AbortSignal): Promise<ConfigObject[]> {
  const values: ConfigObject[] = [], cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await transport.request(method, cursor ? { cursor } : {}, signal);
    const page = result[field];
    if (!Array.isArray(page) || !page.every(record)) throw new Error('Invalid MCP discovery page');
    values.push(...page);
    if (result.nextCursor !== undefined && typeof result.nextCursor !== 'string') throw new Error('Invalid MCP cursor');
    cursor = result.nextCursor as string | undefined;
    if (cursor && cursors.has(cursor)) throw new Error('Repeated MCP cursor');
    if (cursor) cursors.add(cursor);
    if (values.length > 10000 || cursors.size > 100) throw new Error('MCP discovery exceeds budget');
  } while (cursor);
  return values;
}

function resourceTool(server: string, definition: ConfigObject, transport: McpTransport): McpListedTool {
  const { name, uri, description } = definition;
  if (typeof name !== 'string' || typeof uri !== 'string') throw new Error('Invalid MCP resource definition');
  return { name: wrappedToolName(server, 'resource_' + name), remoteName: name, feature: 'resource',
    description: '[MCP Resource] ' + String(description ?? name) + '\nURI: ' + uri,
    parameters: { type: 'object', properties: {}, additionalProperties: false }, concurrencySafe: true,
    async execute(_args, signal) {
      const reply = await transport.request('resources/read', { uri }, signal);
      if (!Array.isArray(reply.contents)) throw new Error('Invalid MCP resource result');
      const text = reply.contents.filter(record).map(content => typeof content.text === 'string' ? content.text :
        typeof content.blob === 'string' ? '[Binary resource: ' + content.blob.length + ' bytes]' : '');
      return { status: 'ok', content: text.join('\n') || '(no output)' };
    }, close: () => transport.close(),
  };
}

function promptTool(server: string, definition: ConfigObject, transport: McpTransport): McpListedTool {
  const { name, description } = definition;
  if (typeof name !== 'string') throw new Error('Invalid MCP prompt definition');
  const properties: ConfigObject = Object.create(null), required: string[] = [];
  if (Array.isArray(definition.arguments)) for (const arg of definition.arguments) {
    if (!record(arg) || typeof arg.name !== 'string' || Object.hasOwn(properties, arg.name)) throw new Error('Invalid MCP prompt argument');
    properties[arg.name] = { type: 'string', ...(typeof arg.description === 'string' ? { description: arg.description } : {}) };
    if (arg.required === true) required.push(arg.name);
  }
  return { name: wrappedToolName(server, 'prompt_' + name), remoteName: name, feature: 'prompt',
    description: '[MCP Prompt] ' + String(description ?? name),
    parameters: { type: 'object', properties, required, additionalProperties: false }, concurrencySafe: true,
    async execute(args, signal) {
      const reply = await transport.request('prompts/get', { name, arguments: args }, signal);
      if (!Array.isArray(reply.messages)) throw new Error('Invalid MCP prompt result');
      const text = reply.messages.filter(record).flatMap(message => (Array.isArray(message.content) ? message.content : [message.content])
        .filter(record).flatMap(block => typeof block.text === 'string' && block.type === 'text' ? [block.text] : []));
      return { status: 'ok', content: text.join('\n') || '(no output)' };
    }, close: () => transport.close(),
  };
}

export async function connectMcpTools(serverName: string, transport: McpTransport, signal?: AbortSignal): Promise<McpListedTool[]> {
  try {
    const initialized = await transport.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'nanobot-runtime-ts', version: '0.0.0' } }, signal);
    if (!['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(String(initialized.protocolVersion))) throw new Error('Unsupported MCP protocol version');
    await transport.notify('notifications/initialized', {}, signal);
    const tools: McpListedTool[] = [], names = new Set<string>();
    const capabilities = record(initialized.capabilities) ? initialized.capabilities : {};
    const extrasOnly = (record(capabilities.resources) || record(capabilities.prompts)) && !record(capabilities.tools);
    const definitions = extrasOnly ? [] : await mcpList(transport, 'tools/list', 'tools', signal);
    for (const definition of definitions) {
      if (typeof definition.name !== 'string' || !record(definition.inputSchema)) throw new Error('Invalid MCP tool definition');
      if (definition.inputSchema.type !== 'object') throw new Error('MCP tool input schema must have object root');
      const remoteName = definition.name, name = wrappedToolName(serverName, remoteName);
      if (names.has(name)) throw new Error('MCP tool name collision: ' + name);
      names.add(name);
      const replaySafe = record(definition.annotations) && (definition.annotations.readOnlyHint === true || definition.annotations.idempotentHint === true);
      tools.push({ name, remoteName, feature: 'tool', description: typeof definition.description === 'string' ? definition.description : remoteName, parameters: structuredClone(definition.inputSchema),
        async execute(args, operationSignal) {
          let result: ConfigObject;
          try { result = await transport.request('tools/call', { name: remoteName, arguments: args }, operationSignal); }
          catch (error) {
            operationSignal.throwIfAborted();
            if (!replaySafe && error instanceof McpResponseLostError) return { status: 'error', content: '(MCP tool call outcome is unknown; lost its response. The operation may have completed and was not replayed after this failure. Check its outcome before retrying to avoid duplicate side effects.)' };
            throw error;
          }
          if (!Array.isArray(result.content)) throw new Error('Invalid MCP tool result');
          const content: Json = result.content.map(block => record(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : block);
          return { status: result.isError ? 'error' : 'ok', content: content.every(block => typeof block === 'string') ? content.join('\n') : content };
        }, close: () => transport.close(),
      });
    }
    for (const feature of ['resources', 'prompts'] as const) {
      if (!record(capabilities[feature])) continue;
      try {
        const definitions = await mcpList(transport, feature + '/list', feature, signal);
        const convert = feature === 'resources' ? resourceTool : promptTool;
        for (const definition of definitions) {
          const tool = convert(serverName, definition, transport);
          if (!names.has(tool.name)) { names.add(tool.name); tools.push(tool); }
        }
      } catch { signal?.throwIfAborted(); }
    }
    if (!tools.length) await transport.close();
    return tools;
  } catch (error) { await transport.close(); signal?.throwIfAborted(); throw error; }
}
