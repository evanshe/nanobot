import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { stripPythonWhitespace } from '../python-text.ts';
const ipv6 = new BlockList(); ipv6.addAddress('::1', 'ipv6');
function host(raw: string): boolean { let value = stripPythonWhitespace(raw).replace(/^["']+|["']+$/g, ''); if (value.startsWith('[')) { const end = value.indexOf(']'); if (end > 0) value = value.slice(1, end); } else if (value.split(':').length === 2 && /^\p{Nd}+$/u.test(value.split(':')[1])) value = value.split(':')[0]; if (value.startsWith('::ffff:')) value = value.slice(7); value = value.replace(/\.+$/, '').toLowerCase(); return value === 'localhost' || isIP(value) === 4 && value.startsWith('127.') || isIP(value) === 6 && ipv6.check(value, 'ipv6'); }
/** Source local-administration policy: transport peer, Host and every forwarded address must remain local. */
export function localGatewayBrowser(request: Pick<IncomingMessage, 'rawHeaders' | 'socket'>): boolean {
  const peer = request.socket.remoteAddress?.replace(/^::ffff:/, ''); if (!peer || !['127.0.0.1', '::1', 'localhost'].includes(peer)) return false; const header = (name: string): string => { const values: string[] = []; for (let i = 0; i < request.rawHeaders.length; i += 2) if (request.rawHeaders[i].toLowerCase() === name) values.push(request.rawHeaders[i + 1]); return values.length === 1 ? values[0] : values.length > 1 ? 'invalid duplicate header' : ''; }; if (!host(header('host'))) return false; const split = (value: string) => value.split(',').map(stripPythonWhitespace).filter(Boolean), values = ['x-forwarded-for', 'x-real-ip', 'x-forwarded-host'].flatMap(name => split(header(name))); for (const entry of split(header('forwarded'))) for (const part of entry.split(';')) { const index = part.indexOf('='); if (index < 0 || !['for', 'host'].includes(stripPythonWhitespace(part.slice(0, index)).toLowerCase())) continue; const value = stripPythonWhitespace(part.slice(index + 1)).replace(/^"+|"+$/g, ''); if (value) values.push(value); } return values.every(host);
}

/** A local-client credential manager is never delegated through a remote data proxy. */
export function localGatewayResources(request: Pick<IncomingMessage, 'rawHeaders' | 'socket'>): boolean {
  if (!localGatewayBrowser(request)) return false;
  const hosts: string[] = [], origins: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index].toLowerCase();
    if (name === 'forwarded' || name.startsWith('x-forwarded-') || name === 'x-real-ip') return false;
    if (name === 'host') hosts.push(request.rawHeaders[index + 1]);
    if (name === 'origin') origins.push(request.rawHeaders[index + 1]);
  }
  if (hosts.length !== 1 || origins.length > 1) return false;
  try { if (request.socket.localPort !== undefined && new URL('http://' + hosts[0]).port !== String(request.socket.localPort)) return false; } catch { return false; }
  if (!origins.length) return true;
  try { return new URL(origins[0]).origin === new URL('http://' + hosts[0]).origin; } catch { return false; }
}
