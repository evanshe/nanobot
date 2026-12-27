import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';

export type ChannelAutomationRoute = Readonly<{ channel: string; chatId: string; metadata: ConfigObject }>;
export type ChannelAvailability = (channel: string) => boolean;

const routeFields: Readonly<Record<string, readonly string[]>> = {
  telegram: ['message_thread_id'], matrix: ['thread_root_event_id', 'thread_reply_to_event_id'],
  feishu: ['message_id', 'thread_id', 'chat_type'],
};
const routingObjectFields: Readonly<Record<string, readonly string[]>> = {
  slack: ['thread_ts'], mattermost: ['root_id', 'thread_ts'],
  linear: ['organization_id', 'agent_session_id', 'issue_id', 'comment_id', 'app_user_id', 'oauth_client_id'],
};

export function channelNotificationMetadata(channel: string, metadata: ConfigObject): ConfigObject {
  const kind = channel.split('.', 1)[0], result: ConfigObject = {};
  for (const key of routeFields[kind] ?? []) {
    const value = metadata[key];
    if (typeof value === 'string' || typeof value === 'number') result[key] = value;
  }
  const nested = metadata[kind], fields = routingObjectFields[kind];
  if (fields && object(nested)) result[kind] = Object.fromEntries(fields.flatMap(key => {
    const item = nested[key];
    return typeof item === 'string' || typeof item === 'number' ? [[key, item]] : [];
  }));
  return result;
}

export function channelBoundRoute(payload: ConfigObject, available?: ChannelAvailability): ChannelAutomationRoute | null {
  const { origin_channel: channel, origin_chat_id: chatId, origin_metadata: metadata, session_key: key } = payload;
  if (!available || typeof channel !== 'string' || typeof chatId !== 'string' || !chatId ||
      typeof key !== 'string' || !key.startsWith(channel + ':') || !object(metadata) ||
      metadata._typescript_channel_delivery !== true || !available(channel)) return null;
  return { channel, chatId, metadata: channelNotificationMetadata(channel, metadata) };
}
