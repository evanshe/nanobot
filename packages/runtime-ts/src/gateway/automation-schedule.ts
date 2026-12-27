import { randomBytes } from 'node:crypto';
import { CronDate, CronExpressionParser } from 'cron-parser';
import { stripPythonWhitespace } from '../python-text.ts';
import type { ConfigObject } from '../config/decoder.ts';
export type AutomationSchedule = { kind: 'at' | 'every' | 'cron'; at_ms: number | null; every_ms: number | null; expr: string | null; tz: string | null };
const words = (text: string) => stripPythonWhitespace(text).split(/[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u);
const macros: Record<string, string> = { '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *' };
const lastDay = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
function yearMatches(raw: string, year: number): boolean { return raw.split(',').some(part => { const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part); if (!match) throw new Error('invalid cron year'); const step = Number(match[2] || '1'); if (!step) throw new Error('invalid cron year step'); let [start, end] = match[1] === '*' ? [1970, 2099] : match[1].split('-').map(Number); end ??= match[2] ? 2099 : start; if (start < 1970 || end > 2099 || start > end) throw new Error('invalid cron year range'); return year >= start && year <= end && (year - start) % step === 0; }); }
function fixedHostZone(): string { const offset = -new Date().getTimezoneOffset(); return 'UTC' + (offset >= 0 ? '+' : '-') + String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0') + ':' + String(Math.abs(offset) % 60).padStart(2, '0'); }
function startMonth(year: number, month: number, zone: string): number { return new CronDate(`${year}-${String(month + 1).padStart(2, '0')}-01T00:00:00`, zone).getTime(); }
/** Date computation for configuration receipts only: no timer, executor or delivery is installed. */
export function nextAutomationCron(expression: string, timezone: string | null, now: number): number {
  if (expression.length > 4096) throw new Error('cron expression exceeds limit'); const original = stripPythonWhitespace(expression).toLowerCase(), expanded = original.startsWith('@') ? macros[original] : expression; if (!expanded) throw new Error('unknown cron macro'); let fields = words(expanded); if (![5, 6, 7].includes(fields.length)) throw new Error('invalid cron field count'); if (fields.some(field => /(?:^|,)h(?=[(/\d*-]|$)/i.test(field))) throw new Error('hashed schedules require a hash identifier'); const zone = timezone || fixedHostZone(); if (timezone) new Intl.DateTimeFormat('en', { timeZone: timezone }); const seed = randomBytes(16).toString('hex'); fields = fields.map(field => field.replace(/(^|,)r(?=[(/\d*-]|$)/gi, '$1H'));
  const [minute, hour, dom, month, dow] = fields, second = fields[5] ?? '0', years = fields[6], nearest = /^(\d+)w$/i.exec(dom); if (/w/i.test(dom) && !nearest || /\dL/i.test(dow)) throw new Error('invalid cron day syntax'); const dowTokens = dow.split(','), specialDow = dowTokens.some(value => /#|^L\d/i.test(value)); if (specialDow && dowTokens.some(value => !/#|^L\d/i.test(value))) throw new Error('mixed ordinal cron weekdays');
  const dowExpressions = specialDow ? dowTokens.map(value => value.replace(/^L([0-7])$/i, '$1L')) : [dow], expressionFor = (day: string, weekday: string, months = month) => [second, minute, hour, day, months, weekday].join(' '), options = { tz: zone, hashSeed: seed }, start = new CronDate(now, zone), endYear = start.getFullYear() + 50;
  // Parse fields even when no matching year exists, as the source validates the expression first.
  const base = CronExpressionParser.parse(expressionFor(nearest ? '*' : dom, '*'), { ...options, currentDate: now }); for (const weekday of dowExpressions) CronExpressionParser.parse(expressionFor('*', weekday), { ...options, currentDate: now }); if (nearest && (Number(nearest[1]) < 1 || Number(nearest[1]) > 31)) throw new Error('invalid nearest weekday'); if (years) { for (const year of [1970, 2099]) yearMatches(years, year); }
  const candidates: number[] = [];
  const next = (expr: string, from: number, until?: number) => { try { return CronExpressionParser.parse(expr, { ...options, currentDate: from, ...(until === undefined ? {} : { endDate: until }) }).next().getTime(); } catch { return null; } };
  if (nearest) {
    for (let year = start.getFullYear(); year <= endYear; year++) { if (years && !yearMatches(years, year)) continue; for (const value of base.fields.month.values) { const m = Number(value) - 1, first = startMonth(year, m, zone), end = m === 11 ? startMonth(year + 1, 0, zone) : startMonth(year, m + 1, zone); if (end <= now) continue; let day = Math.min(Number(nearest[1]), lastDay(year, m)); const weekday = new Date(Date.UTC(year, m, day)).getUTCDay(); if (weekday === 6) day += day === 1 ? 2 : -1; if (weekday === 0) day += day === lastDay(year, m) ? -2 : 1; const candidate = next(expressionFor(String(day), '*', String(m + 1)), Math.max(now, first - 1), end - 1); if (candidate !== null) candidates.push(candidate); } if (candidates.length) break; }
    if (dow !== '*' && dow !== '?') for (const weekday of dowExpressions) { const candidate = nextWithYears(expressionFor('*', weekday)); if (candidate !== null) candidates.push(candidate); }
  } else for (const weekday of dowExpressions) { const candidate = nextWithYears(expressionFor(dom, weekday)); if (candidate !== null) candidates.push(candidate); }
  function nextWithYears(expr: string): number | null { if (!years) { const candidate = next(expr, now); return candidate !== null && new CronDate(candidate, zone).getFullYear() <= endYear ? candidate : null; } for (let year = start.getFullYear(); year <= endYear; year++) { if (!yearMatches(years, year)) continue; const candidate = next(expr, Math.max(now, startMonth(year, 0, zone) - 1), startMonth(year + 1, 0, zone) - 1); if (candidate !== null) return candidate; } return null; }
  if (!candidates.length) throw new Error('cron schedule has no next date'); return Math.min(...candidates);
}
export function isAutomationDeadline(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}
export function nextAutomationRun(schedule: AutomationSchedule, now: number): number | null {
  let next: number | null;
  if (schedule.kind === 'at') next = schedule.at_ms;
  else if (schedule.kind === 'every') next = schedule.every_ms && schedule.every_ms > 0 ? now + schedule.every_ms : null;
  else {
    try { next = schedule.expr ? nextAutomationCron(schedule.expr, schedule.tz, now) : null; }
    catch { return null; }
  }
  return isAutomationDeadline(next) && next > now ? next : null;
}
/** Same ordinary WebUI schedule DTO and user-visible validation; stored schedules are decoded separately. */
export function parseAutomationSchedule(values: ConfigObject): AutomationSchedule | string {
  if (typeof values.kind !== 'string') return 'schedule kind must be a string'; const kind = stripPythonWhitespace(values.kind), positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
  if (kind === 'every') { const every = positive(values.every_ms); return every === null ? 'every schedule requires positive every_ms' : { kind, at_ms: null, every_ms: every, expr: null, tz: null }; }
  if (kind === 'at') { const at = positive(values.at_ms); return at === null ? 'one-time schedule requires positive at_ms' : { kind, at_ms: at, every_ms: null, expr: null, tz: null }; }
  if (kind === 'cron') { if (typeof values.expr !== 'string' || !stripPythonWhitespace(values.expr)) return 'cron schedule requires expr'; if (values.tz !== undefined && values.tz !== null && typeof values.tz !== 'string') return 'cron schedule timezone must be a string'; return { kind, at_ms: null, every_ms: null, expr: stripPythonWhitespace(values.expr), tz: typeof values.tz === 'string' ? stripPythonWhitespace(values.tz) || null : null }; }
  return 'unknown schedule kind';
}

export function validateAutomationSchedule(schedule: AutomationSchedule, now: number): string | null { if (schedule.kind === 'at') return !isAutomationDeadline(schedule.at_ms) ? 'one-time schedule exceeds the supported date range' : schedule.at_ms <= now ? 'one-time schedule must be in the future' : null; if (schedule.kind === 'every') return nextAutomationRun(schedule, now) === null ? 'interval exceeds the supported date range' : null; try { if (schedule.tz) new Intl.DateTimeFormat('en', { timeZone: schedule.tz }); } catch { return 'cron schedule timezone is invalid'; } try { nextAutomationCron(schedule.expr!, schedule.tz, now); return null; } catch { return 'cron schedule is invalid'; } }
