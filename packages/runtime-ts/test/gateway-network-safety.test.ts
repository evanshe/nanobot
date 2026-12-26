import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Configuration } from '@nanobot/runtime';
import type { ConfigData, ConfigObject } from '@nanobot/runtime';
import { decode } from '../src/config/decoder.ts';
import { updateNetworkSafetySettings } from '../src/gateway/settings-network-safety.ts';
import { GatewayReadError } from '../src/gateway/reads.ts';
test('network permission DTO and separate workspace preference match Python aliases and complete pre-write validation', () => {
  const cases: ConfigObject[] = [{}, { webui_allow_local_service_access: false }, { webuiAllowLocalServiceAccess: 'YES' }, { allow_local_preview_access: 'no' }, { allowLocalPreviewAccess: true }, { webui_allow_local_service_access: null }, { webui_allow_local_service_access: '', allow_local_preview_access: true }, { webui_default_access_mode: ' Full ' }, { webuiDefaultAccessMode: 'restricted' }, { webui_default_access_mode: null }, { webui_default_access_mode: 'broken', webui_allow_local_service_access: false }, { webui_allow_local_service_access: 'on' }, { webuiAllowLocalServiceAccess: [] }, { webui_default_access_mode: 'default', webui_allow_local_service_access: false }, { webui_allow_local_service_access: false, webuiAllowLocalServiceAccess: true }];
  const root = fileURLToPath(new URL('../../../', import.meta.url)), child = spawnSync(join(root, '.venv/bin/python'), [fileURLToPath(new URL('./gateway-network-safety-reference.py', import.meta.url))], { cwd: root, env: { PATH: '', HOME: '/tmp', PYTHONPATH: root }, input: JSON.stringify(cases), encoding: 'utf8' }); assert.equal(child.status, 0, child.stderr);
  const actual = cases.map(values => { const current = new Configuration(decode({}) as ConfigData, '/synthetic/config.json', '/synthetic', {}); try { const result = updateNetworkSafetySettings(current, values); return { changed: result.changed, mode: result.defaultAccessMode ?? null, local: result.next.data.tools.webuiAllowLocalServiceAccess }; } catch (error) { assert.ok(error instanceof GatewayReadError); return { error: error.message }; } }); assert.deepEqual(actual, JSON.parse(child.stdout));
});
