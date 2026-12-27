import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

export class UnsafeUrlError extends Error {}
export type NetworkResolver = (hostname: string) => Promise<readonly string[]>;
const blocked = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '::/128', '::1/128', 'fc00::/7', 'fe80::/10'];
type AddressRanges = { ipv4: BlockList; ipv6: BlockList };
function ranges(cidrs: readonly string[]): AddressRanges {
  const list = { ipv4: new BlockList(), ipv6: new BlockList() };
  for (const cidr of cidrs) {
    const [address, bits, ...rest] = cidr.split('/');
    const family = isIP(address);
    const prefix = bits === undefined ? (family === 4 ? 32 : 128) : Number(bits);
    if (!family || rest.length || (bits !== undefined && !/^\d+$/.test(bits)) || !Number.isInteger(prefix) || prefix < 0 || prefix > (family === 4 ? 32 : 128)) continue;
    list[family === 4 ? 'ipv4' : 'ipv6'].addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}
const deny = ranges(blocked);
const loopback = ranges(['127.0.0.0/8', '::1/128']);
function normalizeAddress(address: string): string {
  if (isIP(address) !== 6) return address;
  const canonical = new URL(`http://[${address}]/`).hostname;
  const mapped = /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/i.exec(canonical);
  if (!mapped) return address;
  const value = Number.parseInt(mapped[1], 16) * 65536 + Number.parseInt(mapped[2], 16);
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}
function contains(list: AddressRanges, address: string): boolean {
  address = normalizeAddress(address);
  const family = isIP(address);
  if (!family) throw new UnsafeUrlError(`Invalid resolved address: ${address}`);
  return list[family === 4 ? 'ipv4' : 'ipv6'].check(address, family === 4 ? 'ipv4' : 'ipv6');
}
export class OutboundNetworkPolicy {
  readonly #allowed: AddressRanges;
  readonly #resolve: NetworkResolver;
  readonly #origins?: ReadonlySet<string>;
  constructor(options: { allowedCidrs?: readonly string[]; resolver?: NetworkResolver; allowedOrigins?: readonly string[] } = {}) {
    this.#origins = options.allowedOrigins === undefined ? undefined : new Set(options.allowedOrigins.map(value => new URL(value).origin));
    this.#allowed = ranges(options.allowedCidrs ?? []);
    this.#resolve = options.resolver ?? (async hostname => (await lookup(hostname, { all: true })).map(item => item.address));
  }
  async resolveTarget(input: string, options: { allowLoopback?: boolean; signal?: AbortSignal } = {}): Promise<{ url: URL; addresses: readonly string[] }> {
    options.signal?.throwIfAborted();
    if (/[\x00-\x20\x7f-\x9f]/u.test(input)) throw new UnsafeUrlError('Invalid URL: whitespace or control characters');
    let url: URL;
    try { url = new URL(input); } catch { throw new UnsafeUrlError('Invalid URL'); }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new UnsafeUrlError('Only http/https targets are allowed');
    if (this.#origins && !this.#origins.has(url.origin)) throw new UnsafeUrlError('URL origin is outside the explicit pilot service scope');
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    let addresses: readonly string[];
    try { addresses = isIP(hostname) ? [hostname] : await abortableResolution(this.#resolve(hostname), options.signal); }
    catch { options.signal?.throwIfAborted(); throw new UnsafeUrlError(`Cannot resolve hostname: ${hostname}`); }
    options.signal?.throwIfAborted();
    if (!addresses.length) throw new UnsafeUrlError(`Cannot resolve hostname: ${hostname}`);
    const literalLoopback = hostname.toLowerCase().replace(/\.$/, '') === 'localhost' || (isIP(hostname) !== 0 && contains(loopback, hostname));
    const permittedLoopback = options.allowLoopback && literalLoopback && addresses.every(address => contains(loopback, address));
    for (const address of addresses) {
      if (!permittedLoopback && !contains(this.#allowed, address) && contains(deny, address)) throw new UnsafeUrlError(`Blocked private/internal address: ${address}`);
    }
    return { url, addresses: [...new Set(addresses)] };
  }
}

/** Resolver promises are observed after cancellation; no request starts from their late result. */
async function abortableResolution(pending: Promise<readonly string[]>, signal?: AbortSignal): Promise<readonly string[]> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}
