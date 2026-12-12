import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ToolRegistry, validateToolArguments } from '@nanobot/runtime';
import type { ConfigObject } from '@nanobot/runtime';

test('tool schemas enforce Unicode, exact decimal multiples, references and composition without coercion', async () => {
  const schema: ConfigObject = { type: 'object', properties: { amount: { type: 'number', multipleOf: 0.01 }, name: { type: 'string', pattern: '^\\p{L}+$' }, limit: { $ref: '#/$defs/limit' } }, required: ['amount', 'name'], additionalProperties: false, $defs: { limit: { anyOf: [{ type: 'null' }, { type: 'integer', minimum: 1, maximum: 5 }] } } };
  const valid = { amount: 4.02, name: '北京', limit: 2 };
  assert.deepEqual(validateToolArguments(valid, schema), []);
  for (const args of [{ ...valid, amount: 4.021 }, { ...valid, name: '123' }, { ...valid, limit: '2' }, { ...valid, limit: true }, { ...valid, extra: 1 }, { name: '北京' }]) assert.ok(validateToolArguments(args, schema).length);
  assert.ok(validateToolArguments({}, { $ref: 'https://synthetic.test/schema' }).length);
  assert.ok(validateToolArguments({}, { $async: true, type: 'object' }).length);
  assert.ok(validateToolArguments({ amount: Infinity }, schema).length);
  let calls = 0;
  const registry = new ToolRegistry([{ name: 'synthetic', description: 'schema fixture', parameters: schema, execute: async args => { calls++; args.name = 'changed'; return { status: 'ok', content: 'accepted' }; } }]);
  assert.equal((await registry.execute('synthetic', valid, new AbortController().signal)).status, 'ok'); assert.equal(valid.name, '北京');
  assert.equal((await registry.execute('synthetic', { ...valid, amount: 4.021 }, new AbortController().signal)).status, 'error'); assert.equal(calls, 1);
  await registry.close(); await assert.rejects(registry.execute('synthetic', valid, new AbortController().signal), /closed/);
});
test('schema acceptance matches Python public validator for supported MCP constraints', () => {
  const cases = [4.02, 4.021, 0.3, 0.30000000000000004, -4.02, 1e-7].map(value => ({ value, schema: { type: 'number', multipleOf: 0.01 } }));
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const reference = spawnSync(process.env.NANOBOT_TEST_PYTHON ?? `${root}.venv/bin/python`, ['-c', 'import json,sys; from nanobot.agent.tools.json_schema import validate_value; print(json.dumps([not validate_value(case["value"], case["schema"]) for case in json.load(sys.stdin)]))'], { cwd: root, env: { ...process.env, PYTHONPATH: root }, input: JSON.stringify(cases), encoding: 'utf8' });
  assert.equal(reference.status, 0, reference.stderr);
  assert.deepEqual(cases.map(item => validateToolArguments(item.value, item.schema).length === 0), JSON.parse(reference.stdout));
});

test('registry does not replace a non-object root schema with an executable object contract', async () => {
  let calls = 0;
  const registry = new ToolRegistry([{ name: 'invalid_root', description: 'synthetic root mismatch', parameters: { type: 'array', items: { type: 'string' } }, execute: async () => { calls++; return { status: 'ok', content: 'must not execute' }; } }]);
  try { assert.equal((await registry.execute('invalid_root', {}, new AbortController().signal)).status, 'error'); assert.equal(calls, 0); }
  finally { await registry.close(); }
});
