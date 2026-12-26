import { setImmediate as yieldToEvents } from 'node:timers/promises';
import type { ConfigObject } from '../config/decoder.ts';
import { splitPythonLines } from '../python-text.ts';
type Code = { tag: 'equal' | 'insert' | 'delete'; srcStart: number; srcEnd: number; dstStart: number; dstEnd: number };
/** Bit-parallel alignment follows rapidfuzz LCSseq_py (MIT, Copyright 2022 Max Bachmann).
 * See ../../THIRD_PARTY_NOTICES.md. Bounded row blocks are recomputed during traceback; sensitive snapshots never need an unbounded matrix. */
async function alignment(before: readonly string[], after: readonly string[], signal?: AbortSignal): Promise<Code[]> {
  let prefix = 0; while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let oldEnd = before.length, newEnd = after.length; while (oldEnd > prefix && newEnd > prefix && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
  const old = before.slice(prefix, oldEnd), next = after.slice(prefix, newEnd), n = old.length, m = next.length, reverse: Code[] = [];
  const push = (tag: Code['tag'], srcStart: number, srcEnd: number, dstStart: number, dstEnd: number) => { if (srcStart === srcEnd && dstStart === dstEnd) return; const last = reverse.at(-1); if (last?.tag === tag && last.srcStart === srcEnd && last.dstStart === dstEnd) { last.srcStart = srcStart; last.dstStart = dstStart; } else reverse.push({ tag, srcStart, srcEnd, dstStart, dstEnd }); };
  if (before.length > oldEnd) push('equal', oldEnd, before.length, newEnd, after.length);
  const positions = new Map<string, number[]>(); for (let i = 0; i < n; i++) { const values = positions.get(old[i]); if (values) values.push(i); else positions.set(old[i], [i]); }
  if (!n || !m || !next.some(value => positions.has(value))) { push('delete', prefix, oldEnd, newEnd, newEnd); push('insert', prefix, prefix, prefix, newEnd); }
  else {
    const mask = (1n << BigInt(n)) - 1n, cache = new Map<string, { value: bigint; bytes: number }>(); let cacheBytes = 0, lastYield = Date.now();
    const token = (text: string): bigint => { const hit = cache.get(text); if (hit) { cache.delete(text); cache.set(text, hit); return hit.value; } const values = positions.get(text); if (!values) return 0n; let value = 0n;
      if (values.length <= 64) for (const position of values) value |= 1n << BigInt(position);
      else { const words = new Uint32Array((values.at(-1)! >>> 5) + 1); for (const position of values) words[position >>> 5] |= 1 << (position & 31); value = BigInt('0x' + Array.from(words).reverse().map(word => word.toString(16).padStart(8, '0')).join('')); }
      const bytes = Math.ceil((values.at(-1)! + 1) / 8) + 32; while (cacheBytes + bytes > 8 * 1024 * 1024 && cache.size) { const first = cache.keys().next().value!; cacheBytes -= cache.get(first)!.bytes; cache.delete(first); } cache.set(text, { value, bytes }); cacheBytes += bytes; return value;
    };
    const advance = async (from: number, to: number, initial: bigint, record = false): Promise<{ state: bigint; matrix: bigint[] }> => { let state = initial; const matrix: bigint[] = []; for (let row = from; row < to; row++) { const matched = state & token(next[row]); if (matched) state = ((state + matched) | (state - matched)) & mask; if (record) matrix.push(state); if ((row & 127) === 0) { signal?.throwIfAborted(); if (Date.now() - lastYield >= 5) { await yieldToEvents(); lastYield = Date.now(); signal?.throwIfAborted(); } } } return { state, matrix }; };
    const maxRows = Math.max(1, Math.floor(8 * 1024 * 1024 / (Math.ceil(n / 8) + 32)));
    const trace = async (from: number, to: number, initial: bigint, column: number): Promise<number> => {
      signal?.throwIfAborted(); if (!column) { push('insert', prefix, prefix, from + prefix, to + prefix); return 0; }
      if (to - from > maxRows) { const middle = from + Math.floor((to - from) / 2), state = (await advance(from, middle, initial)).state; const remaining = await trace(middle, to, state, column); return trace(from, middle, initial, remaining); }
      const { matrix } = await advance(from, to, initial, true); let row = to;
      while (row > from && column) {
        if (matrix[row - from - 1] & (1n << BigInt(column - 1))) { push('delete', column - 1 + prefix, column + prefix, row + prefix, row + prefix); column--; }
        else { row--; const previous = row === from ? initial : matrix[row - from - 1]; if (row && !(previous & (1n << BigInt(column - 1)))) push('insert', column + prefix, column + prefix, row + prefix, row + prefix + 1); else { push('equal', column - 1 + prefix, column + prefix, row + prefix, row + prefix + 1); column--; } }
      }
      if (row > from) push('insert', prefix, prefix, from + prefix, row + prefix); return column;
    };
    const remaining = await trace(0, m, mask, n); if (remaining) push('delete', prefix, remaining + prefix, prefix, prefix);
  }
  if (prefix) push('equal', 0, prefix, 0, prefix); signal?.throwIfAborted(); return reverse.reverse();
}
/** Exact source line counts and bounded unified text; this is presentation over authorized snapshots only. */
export async function fileTextDiff(before: string, after: string, path: string, signal?: AbortSignal): Promise<{ added: number; deleted: number; diff: ConfigObject | null }> {
  const old = splitPythonLines(before), next = splitPythonLines(after), codes = await alignment(old, next, signal), added = codes.reduce((count, code) => count + (code.tag === 'insert' ? code.dstEnd - code.dstStart : 0), 0), deleted = codes.reduce((count, code) => count + (code.tag === 'delete' ? code.srcEnd - code.srcStart : 0), 0);
  if (!added && !deleted) return { added, deleted, diff: null };
  const groups: Code[][] = []; let group: Code[] = [];
  for (const [index, source] of codes.entries()) { let code = { ...source }; if (index === 0 && code.tag === 'equal') { code.srcStart = Math.max(code.srcStart, code.srcEnd - 3); code.dstStart = Math.max(code.dstStart, code.dstEnd - 3); } if (index === codes.length - 1 && code.tag === 'equal') { code.srcEnd = Math.min(code.srcEnd, code.srcStart + 3); code.dstEnd = Math.min(code.dstEnd, code.dstStart + 3); }
    if (code.tag === 'equal' && code.srcEnd - code.srcStart > 6) { group.push({ ...code, srcEnd: code.srcStart + 3, dstEnd: code.dstStart + 3 }); groups.push(group); group = []; code.srcStart = code.srcEnd - 3; code.dstStart = code.dstEnd - 3; } group.push(code);
  }
  if (group.some(code => code.tag !== 'equal')) groups.push(group);
  const lines = ['--- ' + path, '+++ ' + path]; let remaining = 500, truncated = false; const range = (start: number, count: number) => count === 1 ? String(start) : `${start},${count}`;
  for (const codes of groups) { if (!remaining) { truncated = true; break; } const body: string[] = []; let overflow = false; for (const code of codes) { const source = code.tag === 'insert' ? next : old, from = code.tag === 'insert' ? code.dstStart : code.srcStart, to = code.tag === 'insert' ? code.dstEnd : code.srcEnd, marker = code.tag === 'equal' ? ' ' : code.tag === 'insert' ? '+' : '-'; for (let i = from; i < to; i++) { if (body.length >= remaining) { overflow = true; break; } body.push(marker + source[i]); } if (overflow) break; }
    truncated ||= overflow; const first = codes[0], last = codes.at(-1)!, oldStart = first.srcStart + Number(last.srcEnd > first.srcStart), newStart = first.dstStart + Number(last.dstEnd > first.dstStart); lines.push(`@@ -${range(oldStart, body.filter(line => line[0] !== '+').length)} +${range(newStart, body.filter(line => line[0] !== '-').length)} @@`); for (const line of body) { const chars = [...line]; if (chars.length > 1201) { lines.push(chars.slice(0, 1201).join('')); truncated = true; } else lines.push(line); } remaining -= body.length;
  }
  return { added, deleted, diff: lines.length === 2 ? null : { format: 'unified', context: 3, truncated, text: lines.join('\n') } };
}
