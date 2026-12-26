import { createHash } from 'node:crypto';
import { normalizeSessionMentionsMetadata } from '../session/mentions.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { HistoryFact } from '../session/history.ts';
import type { HistoryReader } from '../session/history.ts';
import { hiddenHistory, publicHistoryMessage, textContent, equal } from '../session/records.ts';
import type { SqlRead } from '../session/sqlite.ts';
import { parseObject } from '../session/records.ts';
const identities = new WeakMap<HistoryFact, string>();
export const recoveredIdentity = (fact: HistoryFact): string | undefined => identities.get(fact);
type CanonicalTurn = { user: HistoryFact; signature: string[]; answers: ConfigObject[] };
const fields = ['text', 'media_paths', '_local_media', 'cli_apps', 'mcp_presets', 'session_mentions', 'session_message'];
const recoverySignature = (fact: HistoryFact): ConfigObject => Object.fromEntries(fields.filter(field => fact.content[field] !== undefined).map(field => [field, fact.content[field]]));
export function sessionMessageProvenance(value: Json | undefined): ConfigObject | null {
  if (!object(value) || typeof value.message_id !== 'string' || !stripPythonWhitespace(value.message_id) || !object(value.session) || typeof value.session.id !== 'string' || !/^handle_[0-9a-f]{32}$/.test(value.session.id) || typeof value.session.name !== 'string' || !stripPythonWhitespace(value.session.name)) return null;
  return { message_id: [...stripPythonWhitespace(value.message_id)].slice(0, 128).join(''), session: { id: value.session.id.trim().slice(0, 128), name: [...stripPythonWhitespace(value.session.name)].slice(0, 80).join('') } };
}
export function canonicalTurns(key: string, messages: readonly ConfigObject[]): CanonicalTurn[] {
  const result: CanonicalTurn[] = []; let current: CanonicalTurn | null = null;
  messages.forEach((raw, position) => {
    if (raw.role === 'user') current = null;
    if (hiddenHistory(raw)) return;
    const message = publicHistoryMessage(raw);
    if (message.role === 'user') {
      const text = textContent(message.content), stripped = text.replaceAll('\r\n', '\n').trim();
      if (stripped.startsWith("[Subagent '") && stripped.includes('\n\nTask:') && stripped.includes('\n\nResult:') && stripped.includes('Summarize this naturally')) return;
      const content: ConfigObject = { text };
      if (Array.isArray(message.media)) { const media = message.media.filter((value): value is string => typeof value === 'string' && !!value); if (media.length) content.media_paths = media; }
      if (!text && !content.media_paths) return;
      if (Array.isArray(message._local_media) && Array.isArray(content.media_paths)) { const paths = content.media_paths; const local = message._local_media.filter(path => typeof path === 'string' && paths.includes(path)); if (local.length) content._local_media = local; }
      for (const field of ['cli_apps', 'mcp_presets']) if (Array.isArray(message[field])) { const values = message[field].filter(object); if (values.length) content[field] = values; }
      const mentions = normalizeSessionMentionsMetadata(message.session_mentions); if (mentions.length) content.session_mentions = mentions;
      const provenance = sessionMessageProvenance(message.session_message); if (provenance) content.session_message = provenance;
      if (typeof message.input_id === 'string' && message.input_id) content.input_id = message.input_id;
      const turnId = typeof message.webui_turn_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(message.webui_turn_id) ? message.webui_turn_id : null;
      const timestamp = typeof message.timestamp === 'string' ? Date.parse(message.timestamp) : NaN;
      const user = new HistoryFact('input', content, { turnId, phase: turnId ? 'user' : null, createdAtMs: Number.isFinite(timestamp) && timestamp >= 0 ? Math.trunc(timestamp) : 0 });
      identities.set(user, turnId ? `input:${key}:${turnId}` : `canonical:${key}:message:${position}`);
      current = { user, signature: [], answers: [] }; result.push(current);
    } else if (message.role === 'assistant' && current) {
      const text = typeof message.content === 'string' ? message.content : '';
      const media = Array.isArray(message.media) ? message.media.filter((value): value is string => typeof value === 'string' && !!value) : [];
      if (!text.trim() && !media.length) return;
      const content: ConfigObject = { text }; if (media.length) content.media = media;
      if (message.response_input_ids !== undefined) content.response_input_ids = message.response_input_ids;
      if (typeof message.latency_ms === 'number' && message.latency_ms >= 0) content.latency_ms = Math.trunc(message.latency_ms);
      current.answers.push(content); if (text.trim()) current.signature.push(text.trim());
    }
  });
  return result;
}
export function canonicalDisplayFacts(key: string, messages: readonly ConfigObject[]): HistoryFact[] {
  return messages.flatMap(message => {
    if (message.role === 'user') return canonicalTurns(key, [message]).map(turn => turn.user);
    if (message.role !== 'assistant' || hiddenHistory(message)) return [];
    const publicMessage = publicHistoryMessage(message), text = typeof publicMessage.content === 'string' ? publicMessage.content : '';
    const media = Array.isArray(publicMessage.media) ? publicMessage.media.filter((path): path is string => typeof path === 'string' && !!path) : [];
    if (!text.trim() && !media.length) return [];
    const content: ConfigObject = { text }; if (media.length) content.media = media;
    if (publicMessage.response_input_ids !== undefined) content.response_input_ids = publicMessage.response_input_ids;
    if (typeof publicMessage.latency_ms === 'number' && publicMessage.latency_ms >= 0) content.latency_ms = Math.trunc(publicMessage.latency_ms);
    return [new HistoryFact('answer', content)];
  });
}
function signature(entries: readonly [number, HistoryFact][]): string[] {
  const result: string[] = []; let stream = '';
  const flush = (text = stream) => { if (text.trim()) result.push(text.trim()); stream = ''; };
  for (const [, fact] of entries) {
    const text = typeof fact.content.text === 'string' ? fact.content.text : '';
    if (fact.kind === 'answer_fragment') stream += text;
    else if (fact.kind === 'answer_segment') { if (fact.content.resuming === true && fact.content.merge_next === true) { if (typeof fact.content.text === 'string') stream = text; } else flush(typeof fact.content.text === 'string' ? text : stream); }
    else if (fact.kind === 'answer') { flush(); if (text.trim()) result.push(text.trim()); }
    else if (['input', 'reasoning_fragment', 'reasoning_segment', 'completion'].includes(fact.kind)) flush();
  }
  flush(); return result;
}
/** Read-only reconciliation: canonical records supply missing display inputs, never execution. */
export class HistoryBackfill {
  readonly #reader: HistoryReader; readonly #snapshot: SqlRead; readonly #key: string;
  #messages?: ConfigObject[]; #turns?: CanonicalTurn[]; #plan?: Map<number, [number, HistoryFact][]>;
  constructor(snapshot: SqlRead, reader: HistoryReader, key: string) { this.#snapshot = snapshot; this.#reader = reader; this.#key = key; }
  async #messagesSnapshot(): Promise<ConfigObject[]> { return this.#messages ??= (await this.#snapshot.all('SELECT record FROM messages WHERE session_key=? ORDER BY position', [this.#key])).map(row => parseObject(row.record)); }
  async #canonical(): Promise<CanonicalTurn[]> { return this.#turns ??= canonicalTurns(this.#key, await this.#messagesSnapshot()); }
  async #buildPlan(): Promise<Map<number, [number, HistoryFact][]>> {
    if (this.#plan) return this.#plan;
    const canonical = await this.#canonical(), inputs = new Map(canonical.filter(turn => typeof turn.user.content.input_id === 'string').map(turn => [String(turn.user.content.input_id), turn.user]));
    const groups = new Map<number, [number, HistoryFact][]>(), represented = new Set<string>();
    for (const [ordinal, position, fact] of await this.#reader.navigation()) { const group = groups.get(ordinal) ?? []; group.push([position, fact]); groups.set(ordinal, group); if (fact.kind === 'input' && typeof fact.content.input_id === 'string' && fact.content.input_id) represented.add(fact.content.input_id); }
    const references = new Map<number, string[] | null>(), reserved = new Set<string>();
    for (const [ordinal, entries] of groups) {
      const refFacts = entries.filter(([, fact]) => Array.isArray(fact.content.response_input_ids));
      const ids = refFacts.length ? [...new Set(refFacts.flatMap(([, fact]) => (fact.content.response_input_ids as Json[]).filter((id): id is string => typeof id === 'string' && !!id)))] : null;
      references.set(ordinal, ids); for (const id of ids ?? []) if (inputs.has(id)) reserved.add(id);
    }
    const plan = new Map<number, [number, HistoryFact][]>(); let canonicalCursor = 0; const used = new Set<number>();
    for (const [ordinal, entries] of groups) {
      const refs = references.get(ordinal), users: HistoryFact[] = [];
      if (refs) { for (const id of refs) if (!represented.has(id) && inputs.has(id)) { users.push(inputs.get(id)!); represented.add(id); } }
      else {
        const answer = signature(entries), matches = canonical.map((turn, index) => ({ turn, index })).filter(({ turn, index }) => index >= canonicalCursor && answer.length && equal(turn.signature, answer));
        if (matches.length === 1) {
          const { turn, index } = matches[0]; canonicalCursor = index + 1; const id = turn.user.content.input_id;
          if (!entries.some(([, fact]) => fact.kind === 'input') && !used.has(index) && !(typeof id === 'string' && (represented.has(id) || reserved.has(id)))) { used.add(index); users.push(turn.user); if (typeof id === 'string' && id) represented.add(id); }
        }
      }
      const planned: [number, HistoryFact][] = [];
      for (const user of users) {
        const id = user.content.input_id, legacy = !entries.some(([, fact]) => fact.content.response_input_ids !== undefined);
        let index = entries.findIndex(([, fact]) => typeof id === 'string' && Array.isArray(fact.content.response_input_ids) && fact.content.response_input_ids.includes(id) || (!id || legacy) && ['answer', 'answer_segment', 'answer_fragment', 'reasoning', 'reasoning_segment', 'reasoning_fragment', 'progress', 'tool_activity', 'file_activity'].includes(fact.kind));
        if (index < 0) continue;
        const refs = entries[index][1].content.response_input_ids;
        if (typeof id === 'string' && Array.isArray(refs)) { const following = refs.slice(refs.indexOf(id) + 1); const earlier = entries.slice(0, index).findIndex(([, fact]) => fact.kind === 'input' && following.includes(fact.content.input_id)); if (earlier >= 0) index = earlier; }
        planned.push([legacy ? 0 : entries[index][0], user]);
      }
      if (planned.length) plan.set(ordinal, planned);
    }
    return this.#plan = plan;
  }
  async apply(ordinal: number, entries: readonly [number, HistoryFact][], range: { start: number; end: number; total: number }): Promise<{ entries: [number, HistoryFact][]; recovered: boolean }> {
    const needs = await this.#reader.hasMissingInputReferences(ordinal) || (range.start === 0 && (await this.#reader.turns({ after: ordinal, before: ordinal + 1 }))[0]?.userCount === 0 && await this.#reader.hasNavigationAnswer(ordinal));
    let result = [...entries];
    if (needs) for (const [anchor, user] of (await this.#buildPlan()).get(ordinal) ?? []) { if (anchor < range.start || anchor >= range.end) continue; const index = result.findIndex(([position, fact]) => position >= anchor && !recoveredIdentity(fact)); result.splice(index < 0 ? result.length : index, 0, [anchor, user]); }
    const terminal = range.end === range.total, incomplete = terminal ? result.at(-1)?.[1].content.transcript_incomplete === true : await this.#reader.incompleteCompletionMarker(ordinal, range.total - 1);
    if (!incomplete && range.start === 0 && terminal) {
      const bangTurns = new Set(result.filter(([, fact]) => fact.kind === 'input' && typeof fact.content.text === 'string' && fact.content.text.startsWith('!')).map(([, fact]) => fact.turnId));
      if (bangTurns.size && result.some(([, fact]) => fact.kind === 'answer' && bangTurns.has(fact.turnId) && fact.content.render_as !== 'text')) {
        const shells = new Set((await this.#messagesSnapshot()).filter(message => message.role === 'user' && message._command === true && typeof message.content === 'string' && (message.content === '/__shell' || message.content.startsWith('/__shell ')) && bangTurns.has(typeof message.webui_turn_id === 'string' ? message.webui_turn_id : null)).map(message => message.webui_turn_id));
        result = result.map(([position, fact]) => fact.kind === 'answer' && shells.has(fact.turnId) ? [position, new HistoryFact(fact.kind, { ...fact.content, render_as: 'text' }, { turnId: fact.turnId, phase: fact.phase, sequence: fact.sequence, createdAtMs: fact.createdAtMs })] : [position, fact]);
      }
    }
    if (!incomplete) return { entries: result, recovered: false };
    let users = result.filter(([, fact]) => fact.kind === 'input').map(([, fact]) => fact);
    if (range.start > 0) { const position = await this.#reader.uniqueUserPosition(ordinal); if (position !== null && !users.length) { const original = await this.#reader.readEntryPage(ordinal, { start: position, end: position + 1, reverse: false, maxRecords: 1, maxBytes: 20 * 1024 * 1024, allowOversized: true }); users = original.entries.map(([, fact]) => fact); } }
    const matches = users.length === 1 ? (await this.#canonical()).filter(turn => equal(recoverySignature(turn.user), recoverySignature(users[0])) && turn.answers.length) : [];
    if (matches.length !== 1) return { entries: result, recovered: false };
    result = result.filter(([, fact]) => !['answer', 'answer_fragment', 'answer_segment'].includes(fact.kind));
    if (!terminal) return { entries: result, recovered: false };
    const [position, completion] = result.pop()!;
    const occurrences = new Map<string, number>();
    const answers = matches[0].answers.map((content, index) => {
      const fact = new HistoryFact('answer', content, { turnId: completion.turnId, phase: completion.turnId ? 'answer' : null, createdAtMs: Math.max(0, completion.createdAtMs - matches[0].answers.length + index) });
      const raw: ConfigObject = { event: 'message', chat_id: this.#key.slice(10), ...content, created_at_ms: fact.createdAtMs, ...(fact.turnId ? { turn_id: fact.turnId, turn_phase: 'answer' } : {}) };
      const sorted = (value: Json): Json => Array.isArray(value) ? value.map(sorted) : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
      const digest = createHash('sha256').update(JSON.stringify(sorted(raw))).digest('hex').slice(0, 16);
      const occurrence = occurrences.get(digest) ?? 0; occurrences.set(digest, occurrence + 1);
      identities.set(fact, `turn:${ordinal}:synthetic:${digest}:${occurrence}`); return [position, fact] as [number, HistoryFact];
    });
    const { transcript_incomplete: _marker, ...content } = completion.content;
    result.push(...answers, [position, new HistoryFact('completion', content, { turnId: completion.turnId, phase: completion.phase, sequence: completion.sequence, createdAtMs: completion.createdAtMs })]);
    return { entries: result, recovered: true };
  }
}
