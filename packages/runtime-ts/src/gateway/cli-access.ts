import { object } from '../config/decoder.ts';
import { GatewayIsolationError } from './isolation.ts';

const strategies = ['bundled', 'npm', 'pip', 'uv', 'brew'] as const;
export type CliStrategy = typeof strategies[number];
export type CliGrant = Readonly<{
  entryPoint: string;
  strategy: CliStrategy;
  displayName: string;
  version: string;
  packageFile?: string;
  updateFile?: string;
  manager?: string;
  managerArgs: readonly string[];
}>;
export type CliGrantRegistry = Readonly<Record<string, CliGrant>>;
const validText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f]/u.test(value);

export function cliGrants(value: unknown): CliGrantRegistry {
  if (value === undefined) return Object.freeze({});
  if (!object(value) || Object.keys(value).length > 64) throw new GatewayIsolationError('Invalid explicit CLI app grants');
  const identities = new Set<string>();
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([name, raw]) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(name) || !object(raw) ||
      Object.keys(raw).some(key => !['entryPoint', 'strategy', 'displayName', 'version', 'packageFile', 'updateFile', 'manager', 'managerArgs'].includes(key))) {
      throw new GatewayIsolationError('Invalid explicit CLI app grant');
    }
    const identity = name.replaceAll('_', '-');
    if (identities.has(identity)) throw new GatewayIsolationError('Duplicate CLI app plugin identity');
    identities.add(identity);
    const { entryPoint, strategy = 'bundled', displayName = name, version = 'local', packageFile, updateFile, manager, managerArgs = [] } = raw;
    if (!validText(entryPoint) || !strategies.includes(strategy as CliStrategy) || !validText(displayName) || !validText(version) ||
        strategy !== 'bundled' && (!/^[a-zA-Z0-9._+-]+$/u.test(entryPoint) || !validText(packageFile)) ||
        strategy === 'bundled' && (packageFile !== undefined || updateFile !== undefined || manager !== undefined || Array.isArray(managerArgs) && managerArgs.length > 0) ||
        packageFile !== undefined && !validText(packageFile) || updateFile !== undefined && !validText(updateFile) || manager !== undefined && !validText(manager) ||
        !Array.isArray(managerArgs) || managerArgs.length > 16 || !managerArgs.every(validText)) {
      throw new GatewayIsolationError('Invalid CLI app executable or package grant');
    }
    return [name, Object.freeze({ entryPoint, strategy: strategy as CliStrategy, displayName, version, packageFile, updateFile, manager, managerArgs: Object.freeze([...managerArgs]) })];
  })));
}
