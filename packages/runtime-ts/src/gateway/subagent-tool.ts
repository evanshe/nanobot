import type { AgentRuntime } from '../agent/loop.ts';
import type { AgentTools } from '../agent/runner.ts';
import type { InboundMessage } from '../bus/index.ts';
import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { WorkspaceScope } from '../security/workspace.ts';
import type { SessionRecord } from '../session/records.ts';
import { ToolRegistry } from '../tools/registry.ts';
import type { GatewaySubagents } from './subagents.ts';

const string = (description: string): ConfigObject => ({ type: 'string', description });
const parameters: ConfigObject = {
  type: 'object', required: ['action'], additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['create', 'send', 'cancel', 'check'] },
    task: string('Task to delegate'), label: string('Display label for create'),
    temperature: { type: 'number', minimum: 0, maximum: 2 }, wait: { type: 'boolean', default: false },
    task_id: string('Task ID in the current session'), message: string('Message to queue, at most 8,192 UTF-8 bytes'),
  },
};

export function withSubagentTool(base: AgentTools, childBase: AgentTools, owner: GatewaySubagents, session: SessionRecord,
  message: InboundMessage, runtime: AgentRuntime, scope: WorkspaceScope): AgentTools {
  const identity = { key: session.key, generation: session.generation, durable: session.policy.persist, logContent: session.policy.logContent,
    turnId: typeof message.metadata.webui_turn_id === 'string' ? message.metadata.webui_turn_id : null };
  const forbidden = new Set([...session.policy.disabledTools, 'subagent', 'cron', 'create_goal', 'update_goal', 'message', 'send_to_session']);
  const definitions = childBase.definitions.filter(tool => object(tool.function) && typeof tool.function.name === 'string' && !forbidden.has(tool.function.name));
  const available = new Set(definitions.map(tool => (tool.function as ConfigObject).name));
  const child: AgentTools = {
    definitions,
    validate: (name, args) => available.has(name) ? childBase.validate(name, args) : ['Tool is unavailable to the child task.'],
    execute: (name, args, signal, activity) => available.has(name) ? childBase.execute(name, args, signal, activity)
      : Promise.resolve({ status: 'error', content: 'Tool is unavailable to the child task.' }),
    concurrencySafe: name => available.has(name) && (childBase.concurrencySafe?.(name) ?? false),
  };
  const registry = new ToolRegistry([{ name: 'subagent', parameters, concurrencySafe: true,
    description: 'Start, message, cancel or inspect private tasks belonging to this session. Background tasks report their result when finished.',
    async execute(args, signal) {
      signal.throwIfAborted();
      const id = typeof args.task_id === 'string' ? args.task_id : '';
      switch (args.action) {
        case 'create': {
          const inline = args.wait === true || !identity.durable || message.channel !== 'websocket';
          const task = await owner.create({ owner: identity, text: typeof args.task === 'string' ? args.task : '',
            label: typeof args.label === 'string' ? args.label : undefined,
            temperature: typeof args.temperature === 'number' ? args.temperature : undefined,
            inline, tools: child, scope, runtime }, signal);
          if (!inline) return { status: 'ok', content: 'Subagent [' + task.label + '] started (id: ' + task.task_id + '). Its result will be reported when it finishes.' };
          return { status: task.state === 'done' ? 'ok' : 'error', content: task.result ?? task.error ?? 'Subagent ' + task.state + '.' };
        }
        case 'check':
          return { status: 'ok', content: JSON.stringify(id ? await owner.check(identity, id) : { tasks: await owner.list(identity) }) };
        case 'cancel':
          return { status: 'ok', content: JSON.stringify(await owner.cancel(identity, id)) };
        case 'send':
          return { status: 'ok', content: JSON.stringify(await owner.send(identity, id, typeof args.message === 'string' ? args.message : '')) };
        default:
          return { status: 'error', content: 'Unknown subagent action.' };
      }
    },
  }]);
  return {
    definitions: [...base.definitions, ...registry.definitions],
    validate: (name, args) => (name === 'subagent' ? registry : base).validate(name, args),
    execute: (name, args, signal, activity) => (name === 'subagent' ? registry : base).execute(name, args, signal, activity),
    concurrencySafe: name => name === 'subagent' || (base.concurrencySafe?.(name) ?? false),
  };
}
