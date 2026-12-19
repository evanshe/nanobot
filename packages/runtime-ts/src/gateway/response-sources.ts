import { isDeepStrictEqual } from 'node:util';
import type { ResponseSource } from '../bus/index.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { stripThink } from '../session/records.ts';
function sourceObject(source: ResponseSource): ConfigObject { const value: ConfigObject = { provider: source.provider, model: source.model, preset: source.preset }; if (source.fallback !== undefined) value.fallback = source.fallback; return value; }
/** Turn-owned source attribution; a merged stream remains unknown if any visible part is unknown. */
export class GatewayResponseSources {
  #seen = false; #current: ResponseSource | null = null; #content: string | null = null; #sources: ResponseSource[] = []; #unknown = false;
  update(source: ResponseSource | null, content?: string | null): void { this.#seen = true; this.#current = source ? { ...source } : null; this.#content = content ?? null; }
  delta(content: string): void { if (!content) return; const source = this.#content !== null && !stripThink(this.#content).includes(content.trim()) ? null : this.#current; if (!source) this.#unknown = true; else if (!this.#sources.some(previous => isDeepStrictEqual(previous, source))) this.#sources.push({ ...source }); }
  metadata(): ConfigObject { return this.#seen ? { response_sources: this.#unknown ? [] : this.#sources.map(sourceObject) } : {}; }
  end(mergeNext: boolean): void { if (!mergeNext) { this.#sources = []; this.#unknown = false; } }
  final(content: string): ConfigObject { return this.#current && this.#content !== null && stripThink(this.#content).trim() === content.trim() ? { response_sources: [sourceObject(this.#current)] } : {}; }
}
