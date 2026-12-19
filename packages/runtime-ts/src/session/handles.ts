import { createHash, randomInt } from 'node:crypto';
import type { ConfigObject } from '../config/decoder.ts';
import { stripPythonWhitespace } from '../python-text.ts';
export type SessionHandle = Readonly<{ id: string; name: string; sessionKey: string }>;
export type SessionHandleRow = Readonly<{ key: string; createdAt: string; metadata: ConfigObject }>;
const syllables = ["ba", "be", "bi", "bo", "da", "de", "di", "do", "fa", "fe", "fi", "fo", "ga", "ge", "gi", "go", "ha", "he", "hi", "ho", "ja", "je", "ji", "jo", "ka", "ke", "ki", "ko", "ku", "la", "le", "li", "lo", "lu", "ma", "me", "mi", "mo", "mu", "na", "ne", "ni", "no", "nu", "pa", "pe", "pi", "po", "ra", "re", "ri", "ro", "ru", "sa", "se", "si", "so", "su", "ta", "te", "ti", "to", "tu", "va"];
const endings = ["la", "le", "li", "lo", "lu", "ma", "me", "mi", "mo", "mu", "na", "ne", "ni", "no", "nu", "ra", "re", "ri", "ro", "ru", "sa", "se", "si", "so", "su", "ta", "te", "ti", "to", "tu", "va", "ve", "vi", "vo", "vu", "ya", "ye", "yi", "yo", "yu"];
const blocked = new Set(["dago", "homo", "kike", "pedo", "rape"]);
const asciiFolds: Readonly<Record<string, string>> = { 'ß': 'ss', 'ſ': 's', 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };
/** Handles accept only ASCII letters after Python casefold; other Unicode folds remain invalid. */
export function normalizeSessionHandle(value: string): string {
  const stripped = stripPythonWhitespace(value), name = (stripped.startsWith('@') ? stripped.slice(1) : stripped).toLowerCase().replace(/[ßſﬀ-ﬆ]/gu, char => asciiFolds[char]);
  if (!/^[a-z]{4,16}$/.test(name)) throw new TypeError('session handle is invalid'); return name;
}
export function sessionHandleForName(rawKey: string, name: string): SessionHandle {
  const key = stripPythonWhitespace(rawKey); if (!key || [...key].length > 512) throw new TypeError('session key is invalid');
  return { id: 'handle_' + createHash('sha256').update(key).digest('hex').slice(0, 32), name: normalizeSessionHandle(name), sessionKey: key };
}
function gcd(left: number, right: number): number { while (right) { const rest = left % right; left = right; right = rest; } return left; }
function *candidateNames(): Generator<string> {
  for (const count of [2, 3, 4]) {
    const size = syllables.length ** (count - 1) * endings.length, seed = createHash('sha256').update('nanobot-handle-v1:' + count).digest(), start = Number(seed.readBigUInt64BE(0) % BigInt(size)); let step = Number(seed.readBigUInt64BE(8) % BigInt(size)) || 1;
    while (gcd(step, size) !== 1) step++;
    for (let offset = 0; offset < size; offset++) {
      let index = (start + offset * step) % size; const parts = [endings[index % endings.length]]; index = Math.floor(index / endings.length);
      for (let position = 0; position < count - 1; position++) { parts.push(syllables[index % syllables.length]); index = Math.floor(index / syllables.length); }
      if (new Set(parts).size !== parts.length) continue; yield parts.reverse().join('');
    }
  }
}
function allocateName(used: ReadonlySet<string>): string {
  for (const name of candidateNames()) if (!used.has(name) && !blocked.has(name)) return name;
  while (true) { const name = Array.from({ length: 12 }, () => String.fromCharCode(97 + randomInt(26))).join(''); if (!used.has(name) && !blocked.has(name)) return name; }
}
function compare(left: string, right: string): number { const a = [...left].map(char => char.codePointAt(0)!), b = [...right].map(char => char.codePointAt(0)!); for (let index = 0; index < Math.min(a.length, b.length); index++) if (a[index] !== b[index]) return a[index] - b[index]; return a.length - b.length; }
/** Allocate names across persisted conversation owners, preserving valid unique existing handles. */
export function allocateSessionHandles(rows: readonly SessionHandleRow[]): { names: Map<string, string>; updates: Map<string, string> } {
  const used = new Set<string>(), names = new Map<string, string>(), updates = new Map<string, string>(), pending: string[] = [];
  for (const row of [...rows].sort((a, b) => compare(a.createdAt, b.createdAt) || compare(a.key, b.key))) {
    if (row.metadata.session_type !== undefined && row.metadata.session_type !== 'conversation') continue;
    let name = ''; try { if (typeof row.metadata.session_handle === 'string') name = normalizeSessionHandle(row.metadata.session_handle); } catch (error) { if (!(error instanceof TypeError)) throw error; }
    if (!name || used.has(name)) { pending.push(row.key); continue; } names.set(row.key, name); used.add(name);
  }
  for (const key of pending) { const name = allocateName(used); names.set(key, name); updates.set(key, name); used.add(name); }
  return { names, updates };
}
