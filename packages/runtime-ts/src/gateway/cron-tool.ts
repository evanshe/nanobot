import type { ChannelAutomationRoute } from './channel-route.ts';
import { CronDate } from 'cron-parser';
import type { AgentTools, AgentToolResult } from '../agent/runner.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { ToolRegistry } from '../tools/registry.ts';
import type { AutomationJob } from './automation-models.ts';
import { parseAutomationSchedule } from './automation-schedule.ts';
import type { AutomationSchedule } from './automation-schedule.ts';
import type { GatewayAutomations } from './automations.ts';
import { GatewayReadError } from './reads.ts';

const actions = ['add', 'list', 'remove', 'update', 'enable', 'disable', 'history'];
const string = (description: string): ConfigObject => ({ type: 'string', description });
const parameters: ConfigObject = { type: 'object', required: ['action'], additionalProperties: false, properties: {
  action: { type: 'string', enum: actions }, name: string('Job label'),
  message: string('Instructions to execute when the job runs. The final reply returns to the saved chat.'),
  every_seconds: { type: 'integer', minimum: 1 }, cron_expr: string('Cron expression'),
  tz: string('IANA time zone for cron expressions'), at: string('Future ISO datetime for one-time execution'),
  job_id: string('Job ID from list'), include_disabled: { type: 'boolean' },
  limit: { type: 'integer', minimum: 1, maximum: 20 },
} };

function schedule(args: ConfigObject, zone: string, current?: AutomationJob): AutomationSchedule | undefined {
  const { every_seconds: every, cron_expr: expression, at, tz } = args;
  const count = [every, expression, at].filter(value => value !== undefined).length;
  if (count > 1 || tz !== undefined && expression === undefined) throw new GatewayReadError(400, 'Use one schedule and set tz only with cron_expr.');
  if (typeof every === 'number') {
    const result = parseAutomationSchedule({ kind: 'every', every_ms: every * 1000 });
    if (typeof result === 'string') throw new GatewayReadError(400, result);
    return result;
  }
  if (typeof expression === 'string') {
    const timezone = typeof tz === 'string' && tz.trim() ? tz : current?.schedule.kind === 'cron' ? current.schedule.tz : zone;
    const result = parseAutomationSchedule({ kind: 'cron', expr: expression, tz: timezone });
    if (typeof result === 'string') throw new GatewayReadError(400, result);
    return result;
  }
  if (typeof at === 'string') {
    const value = at.trim();
    let milliseconds: number;
    try {
      if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(value)) throw new Error();
      milliseconds = /[T ].*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
        ? Date.parse(value) : new CronDate(value.replace(' ', 'T'), zone).getTime();
      if (!Number.isSafeInteger(milliseconds)) throw new Error();
    } catch { throw new GatewayReadError(400, 'Use a valid ISO date and time.'); }
    return { kind: 'at', at_ms: milliseconds, every_ms: null, expr: null, tz: null };
  }
}

const success = (content: string): AgentToolResult => ({ status: 'ok', content });
export function withCronTool(base: AgentTools, owner: GatewayAutomations, key: string, generation: string, zone: string, destination?: ChannelAutomationRoute): AgentTools {
  const registry = new ToolRegistry([{ name: 'cron', parameters,
    description: 'Schedule reminders and recurring tasks for this chat. New cron schedules and naive dates default to ' + zone + '. Updates retain the existing cron timezone.',
    async execute(args, signal) {
      signal.throwIfAborted();
      const action = args.action;
      if (action === 'add') {
        const message = typeof args.message === 'string' ? args.message.trim() : '', rule = schedule(args, zone);
        if (!message || !rule) return { status: 'error', content: 'Use a non-empty message and one schedule.' };
        const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : [...message].slice(0, 30).join('');
        const job = await owner.createCron({ key, generation, name, message, schedule: rule, signal, destination });
        return success("Created job '" + job.name + "' (id: " + job.id + ')');
      }
      const scopedGeneration = destination ? generation : undefined;
      const jobs = await owner.cronJobs(key, scopedGeneration);
      signal.throwIfAborted();
      if (action === 'list') {
        const selected = jobs.filter(job => job.enabled || args.include_disabled === true);
        return success(selected.length ? JSON.stringify(selected.map(({ id, name, enabled, schedule, state }) => ({ id, name, enabled, schedule, state }))) : 'No scheduled jobs.');
      }
      const job = jobs.find(job => job.id === args.job_id);
      if (!job) return { status: 'error', content: 'Automation job not found in this chat.' };
      if (action === 'history') return success(JSON.stringify(job.state.run_history.slice(-Number(args.limit ?? 5))));
      const rule = action === 'update' ? schedule(args, zone, job) : undefined;
      const values: ConfigObject = { ...(rule ? { schedule: rule } : {}),
        ...(args.message !== undefined ? { message: args.message } : {}), ...(args.name !== undefined ? { name: args.name } : {}) };
      if (action === 'update' && !Object.keys(values).length) return { status: 'error', content: 'Supply a name, message, or schedule to update.' };
      await owner.mutate(action === 'remove' ? 'delete' : String(action), { id: job.id, values }, undefined, key, scopedGeneration);
      return success('Updated automation ' + job.id + '.');
    },
  }]);
  return {
    definitions: [...base.definitions, ...registry.definitions],
    validate: (name, args) => name === 'cron' ? registry.validate(name, args) : base.validate(name, args),
    execute: (name, args, signal, activity) => (name === 'cron' ? registry : base).execute(name, args, signal, activity),
    concurrencySafe: name => name !== 'cron' && (base.concurrencySafe?.(name) ?? false),
  };
}
