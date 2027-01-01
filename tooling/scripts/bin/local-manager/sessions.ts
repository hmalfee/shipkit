import { fs, path } from 'zx';

import { pruneDeadRoutes, removeRoutes, removeRoutesSync } from './routes.ts';
import {
    ensureStateDir,
    isAlivePid,
    SESSIONS_DIR,
    SESSIONS_LOCK_DIR,
    withLock,
} from './utils.ts';

export type ProxyMode = 'sslip' | 'local';

/** Everything one dev session must tear down on exit. */
export interface SessionState {
    /** Registry file for this PID. */
    sessionFile: string;
    /**
     * Routes owned by this session.
     * Mutated as routes are registered, so cleanup always sees the live list.
     */
    hostnames: string[];
}

const isAliveSession = (
    data: unknown,
): data is { pid: number; mode: ProxyMode } =>
    Boolean(
        data &&
        typeof data === 'object' &&
        'pid' in data &&
        isAlivePid(data.pid) &&
        'mode' in data &&
        (data.mode === 'sslip' || data.mode === 'local'),
    );

/**
 * Atomically checks for conflicting active sessions (different mode), prunes
 * stale session files for dead PIDs, and registers this process's session file.
 * Guarded by `SESSIONS_LOCK_DIR` so concurrent `local` and `sslip` cold starts
 * cannot both pass the conflict check.
 */
export async function claimSession(
    mode: ProxyMode,
): Promise<
    { ok: true; sessionFile: string } | { ok: false; conflictMode: string }
> {
    await ensureStateDir();
    await fs.mkdir(SESSIONS_DIR, { recursive: true, mode: 0o700 });
    return withLock(SESSIONS_LOCK_DIR, async () => {
        const files = await fs.readdir(SESSIONS_DIR).catch(() => []);
        for (const f of files) {
            if (f === String(process.pid)) continue;
            const full = path.join(SESSIONS_DIR, f);
            const data: unknown = await fs.readJson(full).catch(() => null);
            if (!isAliveSession(data)) {
                await fs.remove(full).catch(() => undefined);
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
            .catch(() => undefined);
        return { ok: true, sessionFile };
    });
}

/**
 * Removes this session's owned routes, prunes dead routes, and deletes this
 * session's registry file. No sudo is needed — the proxy daemon exits on its
 * own once no live session files remain.
 */
export async function cleanupSession(state: SessionState) {
    const { sessionFile, hostnames } = state;

    await removeRoutes(hostnames);
    await pruneDeadRoutes();
    await fs.remove(sessionFile).catch(() => undefined);
}

/** Sync twin of {@link cleanupSession}, for `process.once('exit')` handlers. */
export function cleanupSessionSync(state: SessionState) {
    const { sessionFile, hostnames } = state;

    removeRoutesSync(hostnames);
    try {
        fs.removeSync(sessionFile);
    } catch {}
}
