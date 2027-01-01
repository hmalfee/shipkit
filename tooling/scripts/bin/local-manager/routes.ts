import { fs } from 'zx';

import type { ProxyMode } from './sessions.ts';

import {
    allocatePorts,
    ensureStateDir,
    isAlivePid,
    ROUTES_FILE,
    ROUTES_LOCK_DIR,
    withLock,
    withLockSync,
} from './utils.ts';

export interface RouteEntry {
    port: number;
    pid: number;
    updatedAt: number;
}

type RouteMap = Record<string, RouteEntry>;

export function isLiveRouteEntry(entry: unknown): entry is RouteEntry {
    return Boolean(
        entry &&
        typeof entry === 'object' &&
        'port' in entry &&
        typeof entry.port === 'number' &&
        Number.isInteger(entry.port) &&
        entry.port > 0 &&
        'pid' in entry &&
        isAlivePid(entry.pid),
    );
}

/** Builds the public hostname for a short route name and mode. */
function hostnameFor(
    name: string,
    mode: ProxyMode,
    lanIp: string | null,
): string {
    return mode === 'sslip' ? `${name}.${lanIp}.sslip.io` : `${name}.local`;
}

function readRoutesSync(): RouteMap {
    try {
        const data: unknown = fs.readJsonSync(ROUTES_FILE);
        return data && typeof data === 'object' ? (data as RouteMap) : {};
    } catch {
        return {};
    }
}

function writeRoutesAtomicSync(routes: RouteMap) {
    const tmp = `${ROUTES_FILE}.${process.pid}.${Date.now()}.tmp`;
    try {
        fs.writeFileSync(tmp, JSON.stringify(routes, null, 2) + '\n', {
            mode: 0o644,
        });
        fs.renameSync(tmp, ROUTES_FILE);
    } catch (err) {
        try {
            fs.unlinkSync(tmp);
        } catch {}
        throw err;
    }
}

function pruneMap(routes: Record<string, unknown>): RouteMap {
    const live: RouteMap = {};
    for (const [hostname, entry] of Object.entries(routes)) {
        if (isLiveRouteEntry(entry)) {
            live[hostname] = entry;
        }
    }
    return live;
}

/**
 * Allocates one free port per name, atomically writes `{ hostname: { port, pid, updatedAt } }`
 * to `routes.json`, and appends each registered hostname onto `registered` immediately
 * so crash/signal handlers always know what to remove.
 */
export async function registerRoutes(
    names: string[],
    mode: 'sslip' | 'local',
    lanIp: string | null,
    registered: string[],
): Promise<Array<{ name: string; hostname: string; port: number }>> {
    await ensureStateDir();
    const ports = await allocatePorts(names.length);
    const entries: Array<{ name: string; hostname: string; port: number }> = [];
    await withLock(ROUTES_LOCK_DIR, async () => {
        const routes = pruneMap(readRoutesSync());
        const now = Date.now();
        for (const [i, name] of names.entries()) {
            const port = ports[i];
            if (port === undefined) {
                throw new Error(`Missing allocated port for route "${name}"`);
            }
            const hostname = hostnameFor(name, mode, lanIp);
            routes[hostname] = { port, pid: process.pid, updatedAt: now };
            registered.push(hostname);
            entries.push({ name, hostname, port });
        }
        writeRoutesAtomicSync(routes);
    });
    return entries;
}

function removeOwnedRoutes(targets: Set<string>) {
    const routes = readRoutesSync();
    let changed = false;
    for (const hostname of targets) {
        if (routes[hostname]?.pid === process.pid) {
            delete routes[hostname];
            changed = true;
        }
    }
    if (changed) writeRoutesAtomicSync(routes);
}

/** Removes routes owned by this process (matching both hostname and PID). */
export async function removeRoutes(hostnames: string[]) {
    if (!hostnames.length) return;
    const targets = new Set(hostnames);
    await ensureStateDir();
    await withLock(ROUTES_LOCK_DIR, async () => {
        removeOwnedRoutes(targets);
    });
}

/** Sync twin of {@link removeRoutes}, for `process.once('exit')` handlers. */
export function removeRoutesSync(hostnames: string[]) {
    if (!hostnames.length) return;
    const targets = new Set(hostnames);
    try {
        withLockSync(ROUTES_LOCK_DIR, () => {
            removeOwnedRoutes(targets);
        });
    } catch {}
}

/** Drops entries whose owning PID is no longer alive. */
export async function pruneDeadRoutes() {
    await ensureStateDir();
    await withLock(ROUTES_LOCK_DIR, async () => {
        const routes = readRoutesSync();
        const live = pruneMap(routes);
        if (Object.keys(live).length !== Object.keys(routes).length) {
            writeRoutesAtomicSync(live);
        }
    });
}
