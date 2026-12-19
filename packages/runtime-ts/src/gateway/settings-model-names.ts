import { stripPythonWhitespace } from '../python-text.ts';
import folding from './casefold.json' with { type: 'json' };
import { settingsCatalog } from './settings-provider-metadata.ts';
import { GatewayReadError } from './reads.ts';
const table: Readonly<Record<string, string>> = folding;
const nonprintable = new RegExp('[' + settingsCatalog.model_name_nonprintable + ']', 'u');
export const settingsModelNameFold = (name: string): string => [...name].map(char => table[char] ?? char).join('');
export function settingsModelName(value: string): string {
  const name = stripPythonWhitespace(value); if (!name) throw new GatewayReadError(400, 'configuration name is required'); if (settingsModelNameFold(name) === 'default') throw new GatewayReadError(400, 'configuration name is reserved'); if ([...name].length > 48) throw new GatewayReadError(400, 'configuration name must be 48 characters or fewer'); if (nonprintable.test(name)) throw new GatewayReadError(400, 'configuration name contains unsupported characters'); return name;
}
