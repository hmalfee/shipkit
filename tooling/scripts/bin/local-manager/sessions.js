import { fs, path } from 'zx';

import { pruneDeadRoutes, removeRoutes, removeRoutesSync } from './routes.js';
import {
    ensureStateDir,
    isAlivePid,
    SESSIONS_DIR,
    SESSIONS_LOCK_DIR,
    withLock,
} from './utils.js';

/**
 * Everything one dev session must tear down on exit.
 * @typedef {object} SessionState
 * @property {string} sessionFile Registry file for this PID.
 * @property {string[]} hostnames Routes owned by this session.
 *   Mutated as routes are registered, so cleanup always sees the live list.
 */

const isAliveSession = (data) => Boolean(data && isAlivePid(data.pid));

/**
 * Atomically checks for conflicting active sessions (different mode), prunes
 * stale session files for dead PIDs, and registers this process's session file.
 * Guarded by `SESSIONS_LOCK_DIR` so concurrent `local` and `sslip` cold starts
 * cannot both pass the conflict check.
 *
 * @param {'sslip'|'local'} mode
 * @returns {Promise<{ ok: true, sessionFile: string } | { ok: false, conflictMode: string }>}
 */
export async function claimSession(mode) {
    await ensureStateDir();
    await fs.mkdir(SESSIONS_DIR, { recursive: true, mode: 0o700 });
    return withLock(SESSIONS_LOCK_DIR, async () => {
        const files = await fs.readdir(SESSIONS_DIR).catch(() => []);
        for (const f of files) {
            if (f === String(process.pid)) continue;
            const full = path.join(SESSIONS_DIR, f);
            const data = await fs.readJson(full).catch(() => null);
            if (!isAliveSession(data)) {
                await fs.remove(full).catch(() => {});
                continue;
            }
            if (data.mode !== mode) {
                return { ok: false, conflictMode: data.mode };
            }
        }
        const sessionFile = path.join(SESSIONS_DIR, String(process.pid));
        await fs
            .writeJson(sessionFile, {
                pid: process.pid,
                mode,
                startedAt: Date.now(),
            })
            .catch(() => {});
        return { ok: true, sessionFile };
    });
}

/**
 * Removes this session's owned routes, prunes dead routes, and deletes this
 * session's registry file. No sudo is needed — the proxy daemon exits on its
 * own once no live session files remain.
 * @param {SessionState} state
 */
export async function cleanupSession(state) {
    const { sessionFile, hostnames } = state;

    await removeRoutes(hostnames);
    await pruneDeadRoutes();
    await fs.remove(sessionFile).catch(() => {});
}

/**
 * Sync twin of {@link cleanupSession}, for `process.once('exit')` handlers.
 * @param {SessionState} state
 */
export function cleanupSessionSync(state) {
    const { sessionFile, hostnames } = state;

    removeRoutesSync(hostnames);
    try {
        fs.removeSync(sessionFile);
    } catch {}
}
