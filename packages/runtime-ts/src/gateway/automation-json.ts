import { object } from '../config/decoder.ts';
import type { Json } from '../config/decoder.ts';
// Persist JSON numeric identity inside route metadata: the source's binding revision distinguishes 1 and 1.0.
const numbers = new WeakMap<object, Map<string, string>>();
export function parseAutomationJson(text: string): unknown { return JSON.parse(text, function(this: object, key: string, value: unknown, context?: { source?: string }) { if (typeof value === 'number' && context?.source) { let entries = numbers.get(this); if (!entries) numbers.set(this, entries = new Map()); entries.set(key, context.source); } return value; }); }
function pythonNumber(value: number, source?: string): string {
  if (!Number.isFinite(value)) throw new Error('automation metadata must contain finite numbers'); if (source && /^-?\d+$/.test(source)) return BigInt(source).toString(); if (!source) return JSON.stringify(value);
  if (Object.is(value, -0)) return '-0.0'; const raw = String(value), magnitude = Math.abs(value);
  if (magnitude && (magnitude >= 1e16 || magnitude < 1e-4)) return value.toExponential().replace(/e([+-])(\d)$/, 'e$10$2'); return Number.isInteger(value) ? raw + '.0' : raw;
}
export function automationJson(value: Json, sorted = false, ascii = false, parent?: object, key?: string): string {
  if (typeof value === 'number') return sorted ? pythonNumber(value, parent && key !== undefined ? numbers.get(parent)?.get(key) : undefined) : parent && key !== undefined && numbers.get(parent)?.has(key) ? numbers.get(parent)!.get(key)! : JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((item, index) => automationJson(item, sorted, ascii, value, String(index))).join(sorted ? ', ' : ',') + ']';
  if (object(value)) return '{' + (sorted ? Object.keys(value).sort((a, b) => { const left = [...a], right = [...b]; for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return left[i].codePointAt(0)! - right[i].codePointAt(0)!; return left.length - right.length; }) : Object.keys(value)).map(key => automationJson(key, sorted, ascii) + (sorted ? ': ' : ':') + automationJson(value[key], sorted, ascii, value, key)).join(sorted ? ', ' : ',') + '}';
  const encoded = JSON.stringify(value); return ascii ? encoded.replace(/[\u007f-\uffff]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')) : encoded;
}
