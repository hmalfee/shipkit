import { fs } from 'zx';

import {
    allocatePorts,
    ensureStateDir,
    isAlivePid,
    ROUTES_FILE,
    ROUTES_LOCK_DIR,
    withLock,
    withLockSync,
} from './utils.js';

/** Builds the public hostname for a short route name and mode. */
function hostnameFor(name, mode, lanIp) {
    return mode === 'sslip' ? `${name}.${lanIp}.sslip.io` : `${name}.local`;
}

function readRoutesSync() {
    try {
        const data = fs.readJsonSync(ROUTES_FILE);
        return data && typeof data === 'object' ? data : {};
    } catch {
        return {};
    }
}

function writeRoutesAtomicSync(routes) {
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

function pruneMap(routes) {
    const live = {};
    for (const [hostname, entry] of Object.entries(routes)) {
        if (entry && isAlivePid(entry.pid)) live[hostname] = entry;
    }
    return live;
}

/**
 * Allocates one free port per name, atomically writes `{ hostname: { port, pid, updatedAt } }`
 * to `routes.json`, and appends each registered hostname onto `registered` immediately
 * so crash/signal handlers always know what to remove.
 *
 * @param {string[]} names
 * @param {'sslip'|'local'} mode
 * @param {string|null} lanIp
 * @param {string[]} registered Mutated: hostnames registered so far.
 * @returns {Promise<Array<{ name: string, hostname: string, port: number }>>}
 */
export async function registerRoutes(names, mode, lanIp, registered) {
    await ensureStateDir();
    const ports = await allocatePorts(names.length);
    const entries = [];
    await withLock(ROUTES_LOCK_DIR, async () => {
        const routes = pruneMap(readRoutesSync());
        const now = Date.now();
        for (const [i, name] of names.entries()) {
            const port = ports[i];
            const hostname = hostnameFor(name, mode, lanIp);
            routes[hostname] = { port, pid: process.pid, updatedAt: now };
            registered.push(hostname);
            entries.push({ name, hostname, port });
        }
        writeRoutesAtomicSync(routes);
    });
    return entries;
}

function removeOwnedRoutes(targets) {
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
export async function removeRoutes(hostnames) {
    if (!hostnames.length) return;
    const targets = new Set(hostnames);
    await ensureStateDir();
    await withLock(ROUTES_LOCK_DIR, async () => {
        removeOwnedRoutes(targets);
    });
}

/** Sync twin of {@link removeRoutes}, for `process.once('exit')` handlers. */
export function removeRoutesSync(hostnames) {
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
