import type { ConfigObject } from '../config/decoder.ts';
import { object } from '../config/decoder.ts';
import type { SessionRecord } from '../session/records.ts';
import { sessionModelHistory, estimateAgentMessageBytes } from '../agent/history.ts';
import { stripPythonWhitespace } from '../agent/skills.ts';
import { storedGatewayUsage } from './usage.ts';
/** Session-owned replay only; never constructs a model prompt or loads image files. */
export async function sessionContextPayload(session: SessionRecord): Promise<ConfigObject> {
  const replay = await sessionModelHistory(session, { dataDirectory: '', includeRuntimeContext: false, preserveNullContent: true });
  const summary = object(session.metadata._last_summary) ? session.metadata._last_summary : {}, text = typeof summary.text === 'string' ? stripPythonWhitespace(summary.text) : '', chars = [...text];
  const replayTokens = replay.reduce((sum, message) => sum + estimateAgentMessageBytes(message), 0), summaryTokens = text ? estimateAgentMessageBytes({ role: 'system', content: text }) : 0;
  return { schema_version: 1, session_key: session.key, total_messages: session.messages.length, archived_messages: Math.min(session.lastArchived, session.messages.length), replay_messages: replay.length, estimated_replay_tokens: replayTokens, estimated_summary_tokens: summaryTokens, estimated_session_tokens: replayTokens + summaryTokens, archived_summary: text ? chars.slice(0, 4000).join('') + (chars.length > 4000 ? '\n... (truncated)' : '') : null, archived_summary_at: typeof summary.last_active === 'string' ? summary.last_active : null, last_usage: storedGatewayUsage(session.metadata._last_usage) };
}
