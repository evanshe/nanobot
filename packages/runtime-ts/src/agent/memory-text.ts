import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../python-text.ts';
import { publicHistoryMessage } from '../session/records.ts';
const ws = '[\\u0009-\\u000d\\u001c-\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
/** The journal's Python strip_think boundary; does not alter earlier display sanitizers. */
export function normalizeMemoryHistoryEntry(entry: string, maxChars = 64000): string {
  const tag = '(?:think|thinking|thought)'; let text = entry.replace(new RegExp(`${ws}+$`, 'u'), '');
  if (text.includes('<')) {
    text = text.replace(/<(?<tag>think|thinking|thought)>[\s\S]*?<\/\k<tag>>/g, '').replace(new RegExp(`^${ws}*<${tag}>[\\s\\S]*$`, 'u'), '');
    text = text.replace(new RegExp(`^${ws}*<thinking/>${ws}*`, 'u'), '').replace(new RegExp(`${ws}*<thinking/>${ws}*$`, 'u'), '');
    text = text.replace(new RegExp(`<${tag}(?![A-Za-z0-9_\\-:>/])`, 'g'), '').replace(new RegExp(`^${ws}*</${tag}>${ws}*`, 'u'), '').replace(new RegExp(`${ws}*</${tag}>${ws}*$`, 'u'), '');
    text = text.replace(new RegExp(`^${ws}*<\\|?channel\\|?>${ws}*`, 'u'), '');
    const prefixes = [...new Set(['think', 'thinking', 'thought'].flatMap(value => Array.from({ length: value.length }, (_, index) => value.slice(0, index + 1))))].sort((a, b) => b.length - a.length).join('|');
    text = text.replace(new RegExp(`(?:</?(?:${prefixes})>?|<\\|?(?:c|ch|cha|chan|chann|channe|channel)(?:\\|?>?)?)$`), '').replace(new RegExp(`^${ws}*<\\|?$`, 'u'), '');
  }
  text = stripPythonWhitespace(text); if (maxChars > 0 && text.length > maxChars) { const prefix: string[] = []; for (const char of text) { if (prefix.length === maxChars) return prefix.join('') + '\n... (truncated)'; prefix.push(char); } } return text;
}
function truthy(value: Json | undefined): boolean { return Array.isArray(value) ? value.length > 0 : object(value) ? Object.keys(value).length > 0 : Boolean(value); }
function reprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  return quote + [...value].map(char => { if (char === '\\') return '\\\\'; if (char === quote) return '\\' + quote; if (char === '\n') return '\\n'; if (char === '\r') return '\\r'; if (char === '\t') return '\\t'; if (char !== ' ' && /[\p{C}\p{Z}]/u.test(char)) { const point = char.codePointAt(0)!; return point < 256 ? '\\x' + point.toString(16).padStart(2, '0') : point < 65536 ? '\\u' + point.toString(16).padStart(4, '0') : '\\U' + point.toString(16).padStart(8, '0'); } return char; }).join('') + quote;
}
/** Python text views of JSON-shaped archive content, not an executable argument decoder. */
function pythonString(value: Json | undefined, repr = false): string {
  if (typeof value === 'string') return repr ? reprString(value) : value;
  if (value === null || value === undefined) return 'None'; if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') { const text = value !== 0 && Math.abs(value) < 0.0001 ? value.toExponential() : String(value); return text.replace(/e([+-])(\d)$/, (_match: string, sign: string, digit: string) => 'e' + sign + '0' + digit); }
  if (Array.isArray(value)) return '[' + value.map(item => pythonString(item, true)).join(', ') + ']';
  return '{' + Object.entries(value).map(([key, item]) => reprString(key) + ': ' + pythonString(item, true)).join(', ') + '}';
}
export function formatArchivedMessages(messages: readonly ConfigObject[]): string {
  const lines: string[] = [];
  for (const source of messages) {
    const message = publicHistoryMessage(source); let value = message.content;
    if (message.role === 'user' && Array.isArray(value)) value = value.map(block => object(block) && ['image_attachment', 'image_url'].includes(String(block.type)) ? { type: 'text', text: '[image]' } : block);
    const text = message.role === 'user' && Array.isArray(value) && value.every(block => object(block) && block.type === 'text' && typeof block.text === 'string') ? value.filter(object).map(block => block.text).join('\n') : truthy(value) ? pythonString(value) : '';
    if (!text) continue;
    let tools = ''; if (truthy(message.tools_used)) { const used = message.tools_used, names = Array.isArray(used) ? used : typeof used === 'string' ? [...used] : object(used) ? Object.keys(used) : null; if (!names || !names.every(value => typeof value === 'string')) throw new TypeError('archive tool names must be strings'); tools = ` [tools: ${names.join(', ')}]`; }
    const timestamp = message.timestamp === null || message.timestamp === undefined ? '?' : pythonString(message.timestamp), role = pythonString(truthy(message.role) ? message.role : 'unknown').toUpperCase();
    lines.push(`[${[...timestamp].slice(0, 16).join('')}] ${role}${tools}: ${text}`);
  }
  return lines.join('\n');
}
export function buildRawMemoryCheckpoint(messages: readonly ConfigObject[], maxChars = 16000): string { return normalizeMemoryHistoryEntry(`[RAW] ${messages.length} messages\n${formatArchivedMessages(messages)}`, maxChars); }
export function prepareRawMemoryArchive(messages: readonly ConfigObject[], maxChars = 16000): { records: readonly string[]; checkpoint: string } {
  const text = normalizeMemoryHistoryEntry(formatArchivedMessages(messages), 0), chars = [...text], size = Math.min(Math.max(1, maxChars), 63000), chunks: string[] = [];
  for (let start = 0; start < chars.length; start += size) chunks.push(chars.slice(start, start + size).join('')); if (!chunks.length) chunks.push('');
  return { records: chunks.map((chunk, index) => `[RAW] ${messages.length} messages${chunks.length > 1 ? ` (part ${index + 1}/${chunks.length})` : ''}\n${chunk}`), checkpoint: normalizeMemoryHistoryEntry(`[RAW] ${messages.length} messages\n${text}`, maxChars) };
}
export function truncateMemoryCheckpoint(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || Buffer.byteLength(text) <= maxTokens) return text;
  const suffix = '\n... (truncated)', prefix = (budget: number) => { const chars: string[] = []; let used = 0; for (const char of text) { const size = Buffer.byteLength(char); if (used + size > budget) break; chars.push(char); used += size; } return chars.join(''); };
  return maxTokens <= Buffer.byteLength(suffix) ? prefix(maxTokens) : prefix(maxTokens - Buffer.byteLength(suffix)) + suffix;
}
export function combineRawMemoryCheckpoint(raw: string, previous: string | null, maxTokens: number): string {
  const limit = Math.max(1, maxTokens); if (!previous) return truncateMemoryCheckpoint(raw, limit);
  const combined = `[Previous archived context]\n${previous}\n\n[Newly archived raw context]\n${raw}`, bounded = truncateMemoryCheckpoint(combined, limit); if (bounded === combined) return combined;
  const section = Math.max(1, Math.floor((limit - 32) / 2)); return truncateMemoryCheckpoint(`[Previous archived context]\n${truncateMemoryCheckpoint(previous, section)}\n\n[Newly archived raw context]\n${truncateMemoryCheckpoint(raw, section)}`, limit);
}
export function archiveReasoningText(text: string): string {
  const tag = '(?:think|thinking|thought)', prefixes = [...new Set(['think', 'thinking', 'thought'].flatMap(value => Array.from({ length: value.length }, (_, index) => value.slice(0, index + 1))))].sort((a, b) => b.length - a.length).join('|');
  return stripPythonWhitespace(text.replace(new RegExp(`^${ws}*<${tag}/>${ws}*`, 'u'), '').replace(new RegExp(`${ws}*<${tag}/>${ws}*$`, 'u'), '').replace(new RegExp(`^${ws}*<${tag}>${ws}*`, 'u'), '').replace(new RegExp(`${ws}*</${tag}>${ws}*$`, 'u'), '').replace(new RegExp(`${ws}*(?:</?(?:${prefixes})>?)$`, 'u'), ''));
}
