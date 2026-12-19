import { object } from '../config/decoder.ts';
import type { ConfigObject, Json } from '../config/decoder.ts';
import { GatewayReadError } from './reads.ts';
/** Bounded inline projection; compressed/shared graph encodings require their owner. */
export function inlineContextGraph(value: Json): ConfigObject {
  if (!object(value) || !Array.isArray(value.nodes) || !Array.isArray(value.edges) || value.nodes.length > 10000 || value.edges.length > 20000) throw new GatewayReadError(501, 'context graph encoding is not implemented');
  const nodes: ConfigObject[] = [], edges: ConfigObject[] = [];
  for (const node of value.nodes) {
    if (!object(node) || typeof node.path !== 'string' || typeof node.name !== 'string' || node.path.length > 4096 || node.name.length > 4096 || !Number.isSafeInteger(node.tokens) || Number(node.tokens) < 0 || !['loaded', 'discovered'].includes(String(node.state))) throw new GatewayReadError(501, 'invalid stored context graph');
    nodes.push({ path: node.path, name: node.name, tokens: node.tokens!, state: node.state! });
  }
  const paths = new Set(nodes.map(node => node.path));
  for (const edge of value.edges) {
    if (!object(edge) || typeof edge.source !== 'string' || typeof edge.target !== 'string' || !paths.has(edge.source) || !paths.has(edge.target)) throw new GatewayReadError(501, 'invalid stored context graph');
    edges.push({ source: edge.source, target: edge.target });
  }
  return { nodes, edges };
}
