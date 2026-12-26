type Version = { epoch: bigint; release: bigint[]; pre: [number, bigint] | null; post: bigint | null; dev: bigint | null; local: string[] | null };
const numeric = (value: string | undefined) => BigInt(value || '0');
function parse(value: string): Version {
  const match = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|b|alpha|beta|c|rc|pre|preview)[-_.]?(\d*))?(?:(?:[-_.]?(post|rev|r)[-_.]?(\d*))|-(\d+))?(?:[-_.]?dev[-_.]?(\d*))?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/i.exec(value.trim());
  if (!match) throw new Error('invalid Python package version');
  const stage = match[3]?.toLowerCase(), dev = /(?:^|[0-9_.-])dev(?:[_.-]?\d*)?(?:\+|$)/i.test(value), post = match[5] !== undefined || match[7] !== undefined;
  return { epoch: numeric(match[1]), release: match[2].split('.').map(BigInt), pre: stage ? [['a', 'alpha'].includes(stage) ? 0 : ['b', 'beta'].includes(stage) ? 1 : 2, numeric(match[4])] : null, post: post ? numeric(match[6] || match[7]) : null, dev: dev ? numeric(match[8]) : null, local: match[9]?.toLowerCase().split(/[-_.]/) ?? null };
}
const compareBig = (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0;
function compare(a: Version, b: Version, local = true): number {
  let result = compareBig(a.epoch, b.epoch); if (result) return result;
  for (let i = 0; i < Math.max(a.release.length, b.release.length); i++) { result = compareBig(a.release[i] ?? 0n, b.release[i] ?? 0n); if (result) return result; }
  const pre = (v: Version): [number, bigint] => v.pre ?? [v.dev !== null && v.post === null ? -1 : 3, 0n], left = pre(a), right = pre(b); if (left[0] !== right[0]) return left[0] - right[0]; result = compareBig(left[1], right[1]); if (result) return result;
  if (a.post !== b.post) { if (a.post === null) return -1; if (b.post === null) return 1; result = compareBig(a.post, b.post); if (result) return result; }
  if (a.dev !== b.dev) { if (a.dev === null) return 1; if (b.dev === null) return -1; result = compareBig(a.dev, b.dev); if (result) return result; }
  if (!local) return 0; if (!a.local || !b.local) return a.local ? 1 : b.local ? -1 : 0;
  for (let i = 0; i < Math.max(a.local.length, b.local.length); i++) { const left = a.local[i], right = b.local[i]; if (left === undefined || right === undefined) return left === undefined ? right === undefined ? 0 : -1 : 1; const ln = /^\d+$/.test(left), rn = /^\d+$/.test(right); result = ln && rn ? compareBig(BigInt(left), BigInt(right)) : ln !== rn ? ln ? 1 : -1 : left < right ? -1 : left > right ? 1 : 0; if (result) return result; } return 0;
}
export function releaseVersion(value: unknown): string { if (typeof value !== 'string' || value.length > 80 || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\.(?:dev|post)(?:0|[1-9]\d*))?$/.test(value)) throw new Error('release version is not canonical'); return value; }
export const compareReleaseVersions = (left: string, right: string): number => compare(parse(left), parse(right));
export const prereleaseVersion = (value: string): boolean => { const version = parse(value); return version.pre !== null || version.dev !== null; };
/** PEP 440 compatibility against the observed interpreter, with prereleases admitted as in the source feed. */
export function pythonVersionMatches(version: string, requirement: string): boolean {
  const actual = parse(version); if (requirement.length > 4096) throw new Error('Python requirement exceeds metadata budget');
  return requirement.split(',').map(part => {
    const text = part.trim(); if (!text) return true; const match = /^(===|~=|==|!=|<=|>=|<|>)\s*(\S+)$/.exec(text); if (!match) throw new Error('invalid Python version requirement'); const [, operator, raw] = match;
    if (operator === '===') return version.toLowerCase() === raw.toLowerCase();
    if (raw.endsWith('.*')) { if (!['==', '!='].includes(operator) || !/^(?:\d+!)?\d+(?:\.\d+)*\.\*$/.test(raw)) throw new Error('invalid Python wildcard'); const expected = parse(raw.slice(0, -2)), equal = actual.epoch === expected.epoch && expected.release.every((value, index) => value === (actual.release[index] ?? 0n)); return operator === '==' ? equal : !equal; }
    const expected = parse(raw); if (expected.local && !['==', '!='].includes(operator)) throw new Error('local versions are invalid for this operator'); const difference = compare(actual, expected, expected.local !== null);
    if (operator === '==') return difference === 0; if (operator === '!=') return difference !== 0; if (operator === '>=') return difference >= 0; if (operator === '<=') return difference <= 0;
    const sameBase = actual.epoch === expected.epoch && actual.release.every((value, index) => value === (expected.release[index] ?? 0n)) && expected.release.every((value, index) => value === (actual.release[index] ?? 0n));
    if (operator === '<') return difference < 0 && !(!expected.pre && expected.dev === null && expected.post === null && sameBase && (actual.pre !== null || actual.dev !== null));
    if (operator === '>') return difference > 0 && !(expected.post === null && actual.post !== null && sameBase) && !(sameBase && actual.local !== null);
    if (expected.release.length < 2) throw new Error('compatible requirement needs two version components'); return difference >= 0 && actual.epoch === expected.epoch && expected.release.slice(0, -1).every((value, index) => value === (actual.release[index] ?? 0n));
  }).every(Boolean);
}
