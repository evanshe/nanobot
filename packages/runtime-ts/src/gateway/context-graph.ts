import { inflateSync } from 'node:zlib';
import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
const MAX_BYTES = 8 * 1024 * 1024;
function inline(value: unknown): ConfigObject | null {
  if (!object(value) || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) return null;
  const nodes: ConfigObject[] = [], edges: ConfigObject[] = [];
  for (const node of value.nodes) {
    if (!object(node) || typeof node.path !== 'string' || typeof node.name !== 'string' || !Number.isSafeInteger(node.tokens) || Number(node.tokens) < 0 || !['loaded', 'discovered'].includes(String(node.state))) return null;
    nodes.push({ path: node.path, name: node.name, tokens: node.tokens!, state: node.state! });
  }
  const paths = new Set(nodes.map(node => node.path));
  for (const edge of value.edges) {
    if (!object(edge) || typeof edge.source !== 'string' || typeof edge.target !== 'string' || !paths.has(edge.source) || !paths.has(edge.target)) return null;
    edges.push({ source: edge.source, target: edge.target });
  }
  return { nodes, edges };
}
function merge(target: ConfigObject, incoming: ConfigObject, accumulate: boolean): ConfigObject {
  // Both graphs have been validated at the storage boundary.
  const nodes = new Map((target.nodes as ConfigObject[]).map(node => [String(node.path), { ...node }]));
  for (const node of incoming.nodes as ConfigObject[]) {
    const previous = nodes.get(String(node.path));
    if (!previous) nodes.set(String(node.path), { ...node });
    else if (node.state === 'loaded') { previous.name = node.name; previous.state = 'loaded'; previous.tokens = accumulate ? Number(previous.tokens) + Number(node.tokens) : Math.max(Number(previous.tokens), Number(node.tokens)); }
  }
  const edges = new Map((target.edges as ConfigObject[]).map(edge => [JSON.stringify([edge.source, edge.target]), edge]));
  for (const edge of incoming.edges as ConfigObject[]) edges.set(JSON.stringify([edge.source, edge.target]), edge);
  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}
/** Decode the Python persisted graph boundary. Invalid optional graphs are omitted. */
export function inlineContextGraph(value: Json): ConfigObject | null {
  if (object(value) && value.kind === 'context_graph_parts') {
    const stage = inlineContextGraph(value.stage), system = inlineContextGraph(value.system), reads = inlineContextGraph(value.reads);
    return stage && system && reads ? inline(merge(merge(stage, system, false), reads, true)) : null;
  }
  if (typeof value !== 'string') return inline(value);
  if (value.length > MAX_BYTES * 2) return null;
  const match = /^graph-columns-v1:(\d+):(\d+):([A-Za-z0-9+/]*={0,2})$/.exec(value); if (!match) return null;
  const logicalBytes = Number(match[1]), bytes = Number(match[2]), encoded = match[3];
  if (!Number.isSafeInteger(logicalBytes) || logicalBytes > MAX_BYTES || !Number.isSafeInteger(bytes) || bytes > MAX_BYTES || encoded.length % 4) return null;
  try {
    const compressed = Buffer.from(encoded, 'base64');
    const expanded: unknown = inflateSync(compressed, { maxOutputLength: MAX_BYTES + 1, info: true });
    if (!object(expanded) || !Buffer.isBuffer(expanded.buffer) || !object(expanded.engine)) return null;
    if (expanded.buffer.length !== bytes || expanded.engine.bytesWritten !== compressed.length) return null;
    const columns: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(expanded.buffer));
    if (!Array.isArray(columns) || columns.length !== 2 || !Array.isArray(columns[0]) || !Array.isArray(columns[1]) || columns[1].length % 2) return null;
    const nodes: ConfigObject[] = [];
    for (const row of columns[0]) { if (!Array.isArray(row) || row.length !== 4) return null; nodes.push({ path: row[0], name: row[1], tokens: row[2], state: row[3] }); }
    const positions: unknown[] = columns[1]; if (positions.some(index => typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= nodes.length)) return null;
    const edges: ConfigObject[] = []; for (let index = 0; index < positions.length; index += 2) edges.push({ source: nodes[Number(positions[index])].path, target: nodes[Number(positions[index + 1])].path });
    const graph = inline({ nodes, edges }); return graph && Buffer.byteLength(JSON.stringify(graph)) <= logicalBytes ? graph : null;
  } catch { return null; }
}
export function contextSnapshot(value: Json): ConfigObject | null {
  if (!object(value) || !Number.isSafeInteger(value.estimated_tokens) || Number(value.estimated_tokens) < 0 || !Number.isSafeInteger(value.context_window_tokens) || Number(value.context_window_tokens) <= 0) return null;
  const graph = inlineContextGraph(value.graph); return graph ? { graph, estimated_tokens: value.estimated_tokens!, context_window_tokens: value.context_window_tokens! } : null;
}
