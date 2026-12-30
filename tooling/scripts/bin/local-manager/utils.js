import net from 'node:net';
import os from 'node:os';

import { $, chalk, echo, fs, path } from 'zx';

const REAL_UID = process.env.SUDO_UID ?? process.getuid?.() ?? 'default';

/** Per-user state directory shared by local-manager and the proxy daemon. */
export const STATE_DIR = path.join(
    os.tmpdir(),
    `shipkit-local-proxy-${REAL_UID}`,
);
export const SESSIONS_DIR = path.join(STATE_DIR, 'sessions');
export const SESSIONS_LOCK_DIR = path.join(STATE_DIR, 'sessions.lock');
export const ROUTES_FILE = path.join(STATE_DIR, 'routes.json');
export const ROUTES_LOCK_DIR = path.join(STATE_DIR, 'routes.lock');
export const PROXY_LOCK_DIR = path.join(STATE_DIR, 'proxy.lock');
export const PROXY_LOG_FILE = path.join(STATE_DIR, 'proxy.log');

/** Header used by proxy-client to query the daemon's health JSON without hijacking app paths. */
export const HEALTH_HEADER = 'x-local-proxy-check';

/** Distinct daemon exit codes so proxy-client reacts deterministically instead of parsing logs. */
export const EXIT_EACCES = 77;
export const EXIT_EADDRINUSE = 98;

/** Ensures the state directory exists with owner-only permissions (0o700). */
export async function ensureStateDir(dir = STATE_DIR) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
}

/** Lightweight alive check via `/proc/<pid>` — sends no signals. */
export function isAlivePid(pid) {
    return Number.isInteger(pid) && pid > 0 && fs.existsSync(`/proc/${pid}`);
}

/** Chowns paths back to the invoking user when running under sudo. */
export function fixOwnership(...paths) {
    if (process.getuid?.() !== 0) return;
    const uid = Number.parseInt(process.env.SUDO_UID ?? '', 10);
    const gid = Number.parseInt(process.env.SUDO_GID ?? '', 10);
    if (Number.isNaN(uid) || Number.isNaN(gid)) return;
    for (const p of paths) {
        try {
            fs.chownSync(p, uid, gid);
        } catch {}
    }
}

/** Reads the last blank-line-separated section of a log file for error diagnostics. */
export async function readLogTail(logPath) {
    const log = await fs.readFile(logPath, 'utf8').catch(() => null);
    if (!log) return '';
    const sections = log.trim().split(/\n\s*\n/);
    const lastSection = sections[sections.length - 1]?.trim();
    return lastSection ? '\n\n' + lastSection : '';
}

/** Shell helper: runs quietly, never throws — callers check exitCode. */
export function run(strings, ...vals) {
    return $({ nothrow: true })(strings, ...vals).quiet();
}

/**
 * Prints setup instructions and exits(1). Shared by privilege checks in
 * proxy-client.js.
 */
export function failSudoSetup(warning, commands, contextLines = []) {
    echo(chalk.yellow(warning));
    for (const line of contextLines) echo(chalk.white(line));
    echo(
        chalk.white(
            `${contextLines.length ? '\n' : ''}Run one of these once, then re-run your command:\n`,
        ),
    );
    const list = Array.isArray(commands) ? commands : [commands];
    for (const cmd of list) {
        if (cmd.label) echo(chalk.white(`  ${cmd.label}`));
        echo(chalk.cyan(`    ${cmd.command ?? cmd}`));
    }
    echo('');
    process.exit(1);
}

const STALE_LOCK_GRACE_MS = 2000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
let lockSeq = 0;

function sleepSync(ms) {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function lockRetryDelayMs() {
    return 15 + Math.floor(Math.random() * 20);
}

function readLockOwner(pidFile) {
    try {
        const parsed = Number.parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
        return Number.isNaN(parsed) ? null : parsed;
    } catch {
        return null;
    }
}

function isLockStale(lockDir, pidFile) {
    const ownerPid = readLockOwner(pidFile);
    if (ownerPid !== null) return !isAlivePid(ownerPid);
    // No pid file yet: wait out the grace window so waiters never steal a
    // brand-new lock between mkdir() and writeFileSync(pidFile).
    try {
        return Date.now() - fs.statSync(lockDir).mtimeMs >= STALE_LOCK_GRACE_MS;
    } catch {
        return false;
    }
}

function tryRemoveStaleLock(lockDir, pidFile) {
    if (!isLockStale(lockDir, pidFile)) return false;
    try {
        fs.unlinkSync(pidFile);
    } catch {}
    try {
        fs.rmdirSync(lockDir);
        return true;
    } catch {
        return false;
    }
}

function acquireLockOnce(lockDir, pidFile) {
    fs.mkdirSync(lockDir);
    const token = `${process.pid}:${Date.now()}:${++lockSeq}`;
    fs.writeFileSync(pidFile, token, { mode: 0o644 });
    return token;
}

function releaseLock(lockDir, pidFile, token) {
    try {
        if (fs.readFileSync(pidFile, 'utf8').trim() !== token) return;
    } catch {
        return;
    }
    try {
        fs.unlinkSync(pidFile);
    } catch {}
    try {
        fs.rmdirSync(lockDir);
    } catch {}
}

/**
 * Runs `fn` under a `mkdir`-based lock at `lockDir` (atomic on local FS).
 * A `pid` file stored *inside* `lockDir` holds `pid:timestamp:seq` so waiters
 * never steal a brand-new lock (grace window when `pid` isn't written yet) and
 * holders only ever release their own acquisition.
 * Gives up after 15s and runs `fn` unlocked.
 */
export async function withLock(lockDir, fn) {
    const pidFile = path.join(lockDir, 'pid');
    const deadline = Date.now() + 15_000;
    let token = null;
    while (true) {
        try {
            token = acquireLockOnce(lockDir, pidFile);
            break;
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            if (tryRemoveStaleLock(lockDir, pidFile)) continue;
            if (Date.now() > deadline) {
                echo(
                    chalk.yellow(
                        `Timed out waiting for another process to release the lock at ${lockDir} — continuing anyway.`,
                    ),
                );
                break;
            }
            await new Promise((r) => setTimeout(r, lockRetryDelayMs()));
        }
    }
    try {
        return await fn();
    } finally {
        if (token) releaseLock(lockDir, pidFile, token);
    }
}

/**
 * Synchronous twin of {@link withLock} for `process.once('exit')` handlers.
 * Re-entrant when this same PID already holds the lock.
 */
export function withLockSync(lockDir, fn, { timeoutMs = 2000 } = {}) {
    const pidFile = path.join(lockDir, 'pid');
    const deadline = Date.now() + timeoutMs;
    let token = null;
    while (true) {
        try {
            token = acquireLockOnce(lockDir, pidFile);
            break;
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            if (readLockOwner(pidFile) === process.pid) {
                return fn();
            }
            if (tryRemoveStaleLock(lockDir, pidFile)) continue;
            if (Date.now() > deadline) break;
            sleepSync(lockRetryDelayMs());
        }
    }
    try {
        return fn();
    } finally {
        if (token) releaseLock(lockDir, pidFile, token);
    }
}

/** Returns the first non-loopback IPv4 address, or null if none is found. */
export function getLanIp() {
    for (const ifaces of Object.values(os.networkInterfaces())) {
        for (const iface of ifaces ?? []) {
            if (iface.family === 'IPv4' && !iface.internal)
                return iface.address;
        }
    }
    return null;
}

/** `my-app` → `MY_APP`. Used for every injected env var prefix. */
export const toEnvKey = (name) => name.toUpperCase().replace(/-/g, '_');

/** POSIX single-quote escaping for building `sh -c` strings. */
export const shellQuote = (arg) => `'${String(arg).replace(/'/g, `'\\''`)}'`;

// Lowercase hostname label that is also a valid env-var prefix once
// upper-cased: starts with a letter, no leading/trailing hyphen.
const MULTI_NAME_RE = /^[a-z]([a-z0-9-]*[a-z0-9])?$/;

/**
 * Rejects duplicate names always, and (only when several names are given,
 * where each becomes an env var prefix) names that aren't hostname/env safe.
 * A lone `--name` keeps its previous permissive behaviour (e.g. `api.myapp`).
 */
export function validateNames(names) {
    const dupes = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
    if (dupes.length) {
        echo(chalk.red(`Duplicate --name value(s): ${dupes.join(', ')}`));
        process.exit(1);
    }
    if (names.length > 1) {
        const bad = names.filter((n) => !MULTI_NAME_RE.test(n));
        if (bad.length) {
            echo(
                chalk.red(
                    `Invalid --name value(s): ${bad.join(', ')}\n` +
                        'With multiple names, each must be lowercase letters, digits and hyphens, ' +
                        'start with a letter, and not end with a hyphen.',
                ),
            );
            process.exit(1);
        }
    }
}

/**
 * Reserves `count` distinct free ports. All sockets stay open until every
 * port is chosen so the OS can't hand out the same one twice. There is still
 * a small window between closing and the app binding; unavoidable without
 * handing the socket over.
 * @returns {Promise<number[]>}
 */
export async function allocatePorts(count) {
    const servers = [];
    try {
        const ports = [];
        for (let i = 0; i < count; i++) {
            const srv = net.createServer();
            servers.push(srv);
            await new Promise((resolve, reject) => {
                srv.once('error', reject);
                srv.listen(0, resolve);
            });
            ports.push(
                /** @type {import('node:net').AddressInfo} */ (srv.address())
                    .port,
            );
        }
        return ports;
    } finally {
        await Promise.all(
            servers.map((s) => new Promise((r) => s.close(() => r()))),
        );
    }
}

/**
 * Parses `--sslip`, `--name <value>` (repeatable), `--persist`
 * (order-independent, must precede the command), plus `ENABLE_SSLIP` env fallback.
 *
 * Note on ports: with zero or one `--name`, the command receives a single
 * `PORT` (and `HOST=127.0.0.1`). With two or more, it receives one
 * `<NAME>_PORT` per name and no `PORT`. Going from two names back to one
 * therefore breaks anything reading `<NAME>_PORT`.
 *
 * @returns {{mode:'sslip'|'local', names:string[], persist:boolean, command:string[]}}
 */
export function parseMode(rawArgs) {
    let args = [...rawArgs];
    let sslipFlagged = false;
    const names = [];
    let persist = false;

    while (
        args[0] === '--sslip' ||
        args[0] === '--name' ||
        args[0] === '--persist'
    ) {
        if (args[0] === '--sslip') {
            sslipFlagged = true;
            args = args.slice(1);
        } else if (args[0] === '--persist') {
            persist = true;
            args = args.slice(1);
        } else {
            if (!args[1] || args[1].startsWith('--')) {
                echo(chalk.red('--name requires a value.'));
                process.exit(1);
            }
            names.push(args[1]);
            args = args.slice(2);
        }
    }

    const mode =
        sslipFlagged || process.env.ENABLE_SSLIP === '1' ? 'sslip' : 'local';
    return { mode, names, persist, command: args };
}
