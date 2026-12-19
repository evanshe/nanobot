import type { Json } from '../config/decoder.ts';
/** Keep binary data out of client activity while preserving model-facing tool results. */
export function projectToolValue(value: Json): Json {
  if (typeof value === 'string') { const candidate = value.trimStart().toLowerCase(); return candidate.startsWith('data:') && candidate.slice(0, 256).includes(';base64,') ? '[binary content omitted from WebUI]' : value; }
  if (Array.isArray(value)) return value.map(projectToolValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, projectToolValue(item)]));
  return value;
}
