import { SessionLocation } from './location.ts';
import { readOwnedSqlite, SqliteDriver } from './sqlite.ts';
import { SessionRepository } from './repository.ts';
import { SessionState } from './state.ts';
import { importLegacyJsonl, finishLegacyIsolation } from './jsonl.ts';
export async function openSessionStore(options: { workspace: string; sessionsRoot: string; capacity?: number; generationExclusions?: readonly string[]; signal?: AbortSignal }): Promise<{ location: SessionLocation; state: SessionState; close(): Promise<void> }> {
  const location = await SessionLocation.open(options.workspace, options.sessionsRoot, { signal: options.signal });
  options.signal?.throwIfAborted();
  const driver = await SqliteDriver.open(`${location.sessionsDirectory}/sessions.sqlite3`), repository = new SessionRepository(driver);
  try {
    await driver.initializeSchema(transaction => importLegacyJsonl(transaction, repository, location.workspace));
    await driver.write(transaction => finishLegacyIsolation(transaction, repository, location.workspace));
    options.signal?.throwIfAborted();
    const state = new SessionState(repository, { capacity: options.capacity, generationExclusions: options.generationExclusions });
    return { location, state, close: () => state.close() };
  } catch (error) { await driver.close(); throw error; }
}


export async function readOwnedSessionGeneration(workspace: string, sessionsRoot: string, key: string,
  authorize: (file: string) => Promise<void>): Promise<string | null> {
  const database = await SessionLocation.ownedDatabase(workspace, sessionsRoot, authorize);
  const [row] = await readOwnedSqlite(database, `SELECT generation FROM sessions WHERE key=?
    AND coalesce(json_extract(metadata,'$._webui_preset_draft'), 0) = 0
    AND (json_type(metadata,'$.session_type') IS NULL OR json_extract(metadata,'$.session_type') = 'conversation')`, [key]);
  return typeof row?.generation === 'string' ? row.generation : null;
}
