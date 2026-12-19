import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextBuilder } from '@nanobot/runtime';
import { newSession } from '../src/session/records.ts';
import { estimateGatewayStatusPrompt } from '../src/gateway/status-command.ts';
import { GatewayReadError } from '../src/gateway/reads.ts';
test('actual status estimator reads approved context but rejects outside, aliased and unrestricted projects before context access', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-status-context-')), workspace = join(directory, 'workspace'), project = join(workspace, 'project'), outside = join(directory, 'outside'), builtin = join(directory, 'builtin'); for (const path of [workspace, project, outside, builtin]) await mkdir(path); await writeFile(join(workspace, 'AGENTS.md'), 'synthetic approved agent instructions'); await writeFile(join(project, 'AGENTS.md'), 'synthetic project instruction '.repeat(70)); await writeFile(join(outside, 'AGENTS.md'), 'SYNTH_FORBIDDEN_STATUS_CONTEXT '.repeat(1000)); await symlink(outside, join(workspace, 'escape'));
  try {
    const context = new ContextBuilder(workspace, { builtinSkillsDirectory: builtin, environment: {} }), original = context.buildTranscript.bind(context), defaults = { defaultWorkspace: workspace, defaultRestrictToWorkspace: true, environment: {} }, session = newSession('websocket:status-context'); let reads = 0; context.buildTranscript = (...args: Parameters<typeof original>) => { reads++; return original(...args); };
    const base = await estimateGatewayStatusPrompt(context, session, [], defaults); session.metadata.workspace_scope = { project_path: project, access_mode: 'restricted' }; const nested = await estimateGatewayStatusPrompt(context, session, [], defaults); assert.ok(base > 0 && nested > base); assert.equal(reads, 2);
    for (const [path, mode] of [[outside, 'restricted'], [join(workspace, 'escape'), 'restricted'], [workspace, 'full']]) { session.metadata.workspace_scope = { project_path: path, access_mode: mode }; await assert.rejects(estimateGatewayStatusPrompt(context, session, [], defaults), error => error instanceof GatewayReadError && error.status === 501); assert.equal(reads, 2, 'rejected projects must not build or read their context'); }
    session.metadata.workspace_scope = { project_path: join(workspace, 'missing'), access_mode: 'restricted' }; await assert.rejects(estimateGatewayStatusPrompt(context, session, [], defaults), error => error instanceof GatewayReadError && error.status === 400); const controller = new AbortController(); controller.abort(new Error('synthetic status cancellation')); await assert.rejects(estimateGatewayStatusPrompt(context, session, [], defaults, controller.signal), /synthetic status cancellation/); assert.equal(reads, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
