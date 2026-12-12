import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export type CredentialAudience = 'client' | 'webui';
type Credential = { expires: number; audience: CredentialAudience };
/** Credentials belong to a process, never to persisted config or client identifiers. */
export class GatewayCredentials {
  readonly gatewayId = randomUUID();
  readonly #issued = new Map<string, Credential>();
  readonly #api = new Map<string, number>();
  readonly #now: () => number;
  readonly #maximum: number;
  constructor(options: { now?: () => number; maximum?: number } = {}) {
    this.#now = options.now ?? (() => performance.now() / 1000);
    this.#maximum = options.maximum ?? 10_000;
    if (!Number.isSafeInteger(this.#maximum) || this.#maximum < 1) throw new RangeError('invalid credential capacity');
  }
  #purge(): void {
    const now = this.#now();
    for (const [token, credential] of this.#issued) if (now > credential.expires) this.#issued.delete(token);
    for (const [token, expires] of this.#api) if (now > expires) this.#api.delete(token);
  }
  issue(ttl: number, audience: CredentialAudience, includeApi: boolean): { token: string; api_token?: string; expires_in: number } | null {
    if (!Number.isFinite(ttl) || ttl <= 0) throw new RangeError('invalid credential lifetime');
    this.#purge();
    if (this.#issued.size >= this.#maximum || includeApi && this.#api.size >= this.#maximum) return null;
    const token = `nbwt_${randomBytes(32).toString('base64url')}`, expires = this.#now() + ttl;
    this.#issued.set(token, { expires, audience });
    if (!includeApi) return { token, expires_in: ttl };
    const api_token = `nbwt_${randomBytes(32).toString('base64url')}`;
    this.#api.set(api_token, expires);
    return { token, api_token, expires_in: ttl };
  }
  take(token: string): CredentialAudience | null {
    this.#purge();
    const credential = this.#issued.get(token);
    this.#issued.delete(token);
    return credential?.audience ?? null;
  }
  checkApi(token: string): boolean { this.#purge(); return this.#api.has(token); }
  clear(): void { this.#issued.clear(); this.#api.clear(); }
}
export function secretMatches(actual: string | undefined, expected: string): boolean {
  if (!actual || !expected) return false;
  const left = Buffer.from(actual), right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}
