import type { Json } from './config/decoder.ts';
/** Python str.strip semantics for persisted names and shared runtime text. */
export const stripPythonWhitespace = (value: string): string => value.replace(/^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu, '');

function reprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  return quote + [...value].map(char => { if (char === '\\') return '\\\\'; if (char === quote) return '\\' + quote; if (char === '\n') return '\\n'; if (char === '\r') return '\\r'; if (char === '\t') return '\\t'; if (char !== ' ' && /[\p{C}\p{Z}]/u.test(char)) { const point = char.codePointAt(0)!; return point < 256 ? '\\x' + point.toString(16).padStart(2, '0') : point < 65536 ? '\\u' + point.toString(16).padStart(4, '0') : '\\U' + point.toString(16).padStart(8, '0'); } return char; }).join('') + quote;
}
/** Python str/repr of JSON-shaped instance values; never an executable argument decoder. */
export function pythonString(value: Json | undefined, repr = false): string {
  if (typeof value === 'string') return repr ? reprString(value) : value;
  if (value === null || value === undefined) return 'None'; if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') { const text = value !== 0 && Math.abs(value) < 0.0001 ? value.toExponential() : String(value); return text.replace(/e([+-])(\d)$/, (_match: string, sign: string, digit: string) => 'e' + sign + '0' + digit); }
  if (Array.isArray(value)) return '[' + value.map(item => pythonString(item, true)).join(', ') + ']';
  return '{' + Object.entries(value).map(([key, item]) => reprString(key) + ': ' + pythonString(item, true)).join(', ') + '}';
}

/** Python str.splitlines semantics used by text tools and authorized edit diffs. */
export function splitPythonLines(content: string): string[] { const values = content.replaceAll('\r\n', '\n').split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u); if (values.at(-1) === '') values.pop(); return values; }
