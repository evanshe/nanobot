import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, OpenAIChatProvider } from '@nanobot/runtime';
import type { ChatRequest } from '@nanobot/runtime';
import { DevelopmentModelRuntime } from '../src/gateway/development-model-runtime.ts';
import { settingsProviderConnection } from '../src/gateway/settings-provider-metadata.ts';
import { publicHistoryMessage } from '../src/session/records.ts';
import { awsEvent } from './provider-native-frames.ts';
import { pythonReference, stub } from './provider-http-fixture.ts';

const apiKey = 'SYNTHETIC_NATIVE_KEY';
const signature = 'SYNTHETIC_PRIVATE_PROVIDER_SIGNATURE';
const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
const messages: ChatRequest['messages'] = [
  { role: 'system', content: 'synthetic instructions' },
  { role: 'user', content: 'find the fixture' },
  { role: 'assistant', tool_calls: [{ id: 'local:tool|previous', function: { name: 'lookup', arguments: '{"key":"known"}' } }] },
  { role: 'tool', tool_call_id: 'local:tool|previous', content: 'found' },
  { role: 'user', content: 'find the next fixture' },
];

test('Anthropic native Messages routes through the selected provider and matches real Python SDK SSE', { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-native-anthropic-'));
  const request: ChatRequest = { messages, model: 'anthropic/claude-opus-4-7', reasoning_effort: 'high', tools, max_tokens: 80 };
  const usage = { input_tokens: 4, output_tokens: 0, cache_read_input_tokens: 2, cache_creation_input_tokens: 4 };
  const frames = [
    { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', content: [], model: 'claude-opus-4-7', stop_reason: null, stop_sequence: null, usage } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先检查' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '已找到' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_fixture', name: 'lookup', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"key":"next"}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ];
  try {
    await stub(async (base, received) => {
      const source = await pythonReference({ base, request, provider: 'anthropic', api_key: apiKey, stream: true });
      const config = await loadConfig(join(directory, 'config.json'), { home: directory, userHome: directory, env: {}, timezone: 'UTC' });
      const connection = settingsProviderConnection(config, 'anthropic')!;
      Object.assign(connection, { apiBase: base, apiKey });
      Object.assign(config.data.agents.defaults, { provider: 'anthropic', model: request.model, reasoningEffort: request.reasoning_effort, maxTokens: 80 });
      const runtime = new DevelopmentModelRuntime({ providerBase: base, apiKey, registered: true }, { async chatStream() { throw new Error('legacy model was selected'); } });
      try {
        const text: string[] = [], thinking: string[] = [], tools: object[] = [], model = runtime.resolve(config).model;
        const response = await model.chatStream(request, {
          onContentDelta: delta => { text.push(delta); },
          onThinkingDelta: delta => { thinking.push(delta); },
          onToolCallDelta: delta => { tools.push(delta); },
        });
        assert.equal(source.response.finish_reason, 'tool_calls', source.response.content ?? '');
        assert.equal(response.finish_reason, source.response.finish_reason);
        assert.deepEqual(response.tool_calls, source.response.tool_calls);
        assert.deepEqual(response.usage, source.response.usage);
        assert.deepEqual({ text, thinking, tools }, { text: source.content, thinking: source.thinking, tools: source.tools });
        assert.deepEqual(received[1].body, received[0].body);
        assert.equal(received[1].path, received[0].path);
        assert.equal(received[1].headers['x-api-key'], apiKey);
        assert.equal(received[1].headers['anthropic-version'], '2023-06-01');
        assert.equal(received[1].headers.authorization, undefined);

        const reply = { role: 'assistant', content: response.content, thinking_blocks: response.thinking_blocks!, tool_calls: [{ id: 'toolu_fixture', function: { name: 'lookup', arguments: { key: 'next' } } }] };
        assert.doesNotMatch(JSON.stringify(publicHistoryMessage(reply)), new RegExp(signature));
        const next = { ...request, messages: [...messages, reply, { role: 'tool', tool_call_id: 'toolu_fixture', content: 'next found' }] };
        await model.chatStream(next);
        assert.match(JSON.stringify(received[2].body), new RegExp(signature));
        config.data.agents.defaults.model = 'anthropic/claude-sonnet-5';
        await runtime.resolve(config).model.chatStream(next);
        assert.doesNotMatch(JSON.stringify(received[3].body), new RegExp(signature));
      } finally { await runtime.close(); }
    }, response => {
      response.setHeader('content-type', 'text/event-stream');
      response.end(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''));
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test('Bedrock Converse sends matching Source requests and consumes fragmented AWS EventStream frames', { timeout: 20_000 }, async () => {
  const request: ChatRequest = { messages, model: 'bedrock/global.anthropic.claude-opus-4-7', reasoning_effort: 'high', tools, max_tokens: 80 };
  const events = [
    { messageStart: { role: 'assistant' } },
    { contentBlockDelta: { contentBlockIndex: 0, delta: { text: '已找到' } } },
    { contentBlockStop: { contentBlockIndex: 0 } },
    { contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: 'tool_fixture', name: 'lookup' } } } },
    { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"key":"next"}' } } } },
    { contentBlockStop: { contentBlockIndex: 1 } },
    { messageStop: { stopReason: 'tool_use' } },
    { metadata: { usage: { inputTokens: 4, outputTokens: 5, cacheReadInputTokens: 2 } } },
  ];
  let closed = false;
  await stub(async (base, requests) => {
    const source = await pythonReference({ base, request, provider: 'bedrock', bedrock_events: events, stream: true });
    const provider = new OpenAIChatProvider({ apiBase: base, apiKey, native: 'bedrock', modelPrefix: ['bedrock'] });
    try {
      const result = await provider.chatStream(request);
      const [sourceRequest] = source.bedrock_requests!;
      const { modelId, ...body } = sourceRequest;
      assert.deepEqual(requests[0].body, body);
      assert.equal(requests[0].path, `/v1/model/${modelId}/converse-stream`);
      assert.equal(requests[0].headers.authorization, 'Bearer ' + apiKey);
      assert.equal(requests[0].headers.accept, 'application/vnd.amazon.eventstream');
      assert.deepEqual(result, source.response);
      const until = Date.now() + 1500;
      while (!closed && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(closed, true);
    } finally { await provider.close(); }
  }, async response => {
    response.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
    response.once('close', () => { closed = true; });
    const encoded = Buffer.concat(events.flatMap(event => Object.entries(event).map(([type, body]) => awsEvent(type, body))));
    for (let offset = 0; offset < encoded.length; offset += 11) {
      response.write(encoded.subarray(offset, offset + 11));
      await new Promise(resolve => setImmediate(resolve));
    }
  });
});
