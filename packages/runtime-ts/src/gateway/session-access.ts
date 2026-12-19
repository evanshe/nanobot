import type { ConfigObject } from '../config/decoder.ts';
import type { SessionState } from '../session/state.ts';
import { normalizeSessionMentionsMetadata } from '../session/mentions.ts';
import { sessionHandleForName } from '../session/handles.ts';
import { stripPythonWhitespace } from '../python-text.ts';
/** Resolve explicit references against this gateway's persisted conversation owner. */
export class GatewaySessionAccess {
  readonly #state: SessionState;
  constructor(state: SessionState) { this.#state = state; }
  async normalizeMentions(raw: unknown, excludeSessionKey?: string, signal?: AbortSignal): Promise<ConfigObject[]> {
    const mentions = normalizeSessionMentionsMetadata(raw); if (!mentions.length) return [];
    const names = await this.#state.ensureSessionHandles(signal), seenKeys = new Set<string>(), seenNames = new Set<string>(), result: ConfigObject[] = [];
    for (const item of mentions) {
      const key = String(item.session_key); if (key === excludeSessionKey || seenKeys.has(key)) continue;
      const metadata = await this.#state.readMetadata(key, signal), name = names.get(key); if (!metadata || !name || seenNames.has(name)) continue;
      const handle = sessionHandleForName(key, name); result.push({ id: handle.id, name: handle.name, session_key: key, title: typeof metadata.title === 'string' ? [...stripPythonWhitespace(metadata.title)].slice(0, 160).join('') : '' }); seenKeys.add(key); seenNames.add(name);
    }
    return result;
  }
}
