import type { ConfigObject } from '../config/decoder.ts';
import { object } from '../config/decoder.ts';
const utf8Truncate = (value: string, bytes: number): string => { if (Buffer.byteLength(value) <= bytes) return value; let result = ''; for (const char of value) { if (Buffer.byteLength(result + char) > bytes - 3) break; result += char; } return result + '…'; };
function traceCount(event: ConfigObject): number {
  const tools = Array.isArray(event.tool_events) ? event.tool_events : [], seen = new Set<string>(); let count = 0;
  for (const tool of tools) {
    if (!object(tool) || !['start', 'end', 'error'].includes(String(tool.phase))) continue;
    const id = typeof tool.call_id === 'string' ? tool.call_id : '';
    if (id && seen.has(id)) continue; if (id) seen.add(id);
    if (typeof tool.name === 'string' && tool.name || object(tool.function) && typeof tool.function.name === 'string' && tool.function.name) count++;
  }
  return count || (!tools.length && typeof event.text === 'string' && event.text ? 1 : 0);
}
/** Build the same bounded activity summary and lazy detail identities as Python. */
export function projectTraces(events: ConfigObject[], ordinal: number): { events: ConfigObject[]; details: Map<string, ConfigObject> } {
  const result: ConfigObject[] = [], details = new Map<string, ConfigObject>(); let pending: ConfigObject[] = [], bytes = 0, count = 0;
  const flush = () => {
    const activity = pending.filter(event => event.event !== 'model_request');
    if (bytes <= 32 * 1024 || !activity.length) result.push(...pending);
    else {
      const first = activity[0], id = String(first.projection_id), ref = `${ordinal}.${id}`, summary = { ...first };
      const last = [...pending].reverse().find(event => typeof event.text === 'string' && event.text)?.text;
      let text = typeof last === 'string' ? last : '';
      if (Buffer.byteLength(text) > 512) { const match = /^([A-Za-z0-9_.-]+)\(/.exec(text.trim()); text = match ? `${utf8Truncate(match[1], 240)}(…)` : utf8Truncate(text, 240); }
      summary.text = text; delete summary.tool_events;
      const sequences = new Map<string, Set<number>>();
      for (const event of activity) if (typeof event.turn_id === 'string' && event.turn_id && typeof event.turn_seq === 'number' && Number.isSafeInteger(event.turn_seq) && event.turn_seq >= 0) { const values = sequences.get(event.turn_id) ?? new Set(); values.add(event.turn_seq); sequences.set(event.turn_id, values); }
      const receipts = [...sequences].map(([turn_id, values]) => { const ranges: number[][] = []; for (const value of [...values].sort((a, b) => a - b)) { const last = ranges.at(-1); if (last && last[1] + 1 === value) last[1] = value; else ranges.push([value, value]); } return { turn_id, ranges }; });
      if (receipts.length) summary.projection_receipts = receipts;
      summary.trace_detail = { ref, bytes, traceCount: Math.max(1, count) };
      details.set(ref, { message_id: id, events: activity }); result.push(summary, ...pending.filter(event => event.event === 'model_request'));
    }
    pending = []; bytes = 0; count = 0;
  };
  for (const event of events) {
    if (event.event === 'model_request') { if (pending.length) pending.push(event); else result.push(event); continue; }
    if (event.event === 'message' && ['tool_hint', 'progress'].includes(String(event.kind))) { pending.push(event); bytes += Buffer.byteLength(JSON.stringify(event)); count += traceCount(event); }
    else { flush(); result.push(event); }
  }
  flush(); return { events: result, details };
}
