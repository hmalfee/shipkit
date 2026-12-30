import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { chalk, echo, fs, path } from 'zx';

import {
    ensureStateDir,
    EXIT_EACCES,
    EXIT_EADDRINUSE,
    failSudoSetup,
    HEALTH_HEADER,
    PROXY_LOCK_DIR,
    PROXY_LOG_FILE,
    readLogTail,
    run,
    STATE_DIR,
    withLock,
} from './utils.js';

const ENTRY_SCRIPT = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'index.js',
);
const PROBE_TIMEOUT_MS = 500;
const START_TIMEOUT_MS = 5000;
const STOP_TIMEOUT_MS = 3000;

/**
 * Queries the running proxy's health endpoint (`GET /` with `x-local-proxy-check: 1`).
 * @returns {Promise<{ ok: boolean, mode: string, tld: string, lanIp: string|null, mdns?: string, privileged?: boolean, pid: number, routeCount: number } | null>}
 */
function probeProxy(port = 80) {
    return new Promise((resolve) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port,
                path: '/',
                method: 'GET',
                timeout: PROBE_TIMEOUT_MS,
                headers: { [HEALTH_HEADER]: '1' },
            },
            (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                    raw += chunk;
                });
                res.on('end', () => {
                    if (res.statusCode !== 200) {
                        resolve(null);
                        return;
                    }
                    try {
                        const data = JSON.parse(raw);
                        resolve(data?.ok ? data : null);
                    } catch {
                        resolve(null);
                    }
                });
            },
        );
        req.on('error', () => resolve(null));
        req.on('timeout', () => {
            req.destroy();
            resolve(null);
        });
        req.end();
    });
}

async function sendSignal(pid, signal) {
    try {
        process.kill(pid, signal);
        return true;
    } catch (err) {
        if (err.code === 'ESRCH') return true;
        if (err.code === 'EPERM') {
            const res = await run`sudo -n kill -${signal} ${pid}`;
            return res.exitCode === 0;
        }
        return false;
    }
}

/** Stops the running proxy by PID and waits until the health endpoint stops responding. */
async function stopProxy(pid, port = 80) {
    if (!pid) return;
    await sendSignal(pid, 'SIGTERM');
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (!(await probeProxy(port))) return;
        await new Promise((r) => setTimeout(r, 100));
    }
    await sendSignal(pid, 'SIGKILL');
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline) {
        if (!(await probeProxy(port))) return;
        await new Promise((r) => setTimeout(r, 100));
    }
}

/**
 * Spawns `index.js --__proxy` (directly or via `sudo -n`) with a pre-opened user-owned
 * log file descriptor, and races healthcheck polling against early child exit.
 * @returns {Promise<{ ok: true, health: { ok: boolean, mode: string, tld: string, lanIp: string|null, mdns?: string, privileged?: boolean, pid: number, routeCount: number } } | { ok: false, exitCode: number|null, spawnError?: Error }>}
 */
async function spawnAndWait(cmd, args, port, expectedTld, expectedMode) {
    const logFd = fs.openSync(PROXY_LOG_FILE, 'w', 0o644);
    let exited = false;
    let exitCode = null;
    let spawnError = null;
    let child;
    try {
        child = spawn(cmd, args, {
            detached: true,
            stdio: ['ignore', logFd, logFd],
        });
        child.once('error', (err) => {
            exited = true;
            spawnError = err;
        });
        child.once('exit', (code) => {
            exited = true;
            exitCode = code;
        });
        child.unref();
    } finally {
        fs.closeSync(logFd);
    }

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (exited) {
            return { ok: false, exitCode, spawnError };
        }
        const health = await probeProxy(port);
        if (
            health &&
            health.mode === expectedMode &&
            health.tld === expectedTld
        ) {
            return { ok: true, health };
        }
        await new Promise((r) => setTimeout(r, 100));
    }
    return { ok: false, exitCode };
}

function buildProxyArgs(mode, tld, lanIp, port) {
    const args = [
        ENTRY_SCRIPT,
        '--__proxy',
        '--state-dir',
        STATE_DIR,
        '--mode',
        mode,
        '--tld',
        tld,
        '--port',
        String(port),
    ];
    if (lanIp) args.push('--lan-ip', lanIp);
    return args;
}

function failPermissionSetup(port, { hasSudo = true } = {}) {
    const commands = [
        {
            label: hasSudo
                ? 'Option 1 (recommended — no sudo ever, survives Node upgrades):'
                : 'Allow unprivileged binding (run as root once; sudo was not found):',
            command: hasSudo
                ? `echo 'net.ipv4.ip_unprivileged_port_start=${port}' | sudo tee /etc/sysctl.d/99-unprivileged-port-${port}.conf && sudo sysctl --system`
                : `echo 'net.ipv4.ip_unprivileged_port_start=${port}' > /etc/sysctl.d/99-unprivileged-port-${port}.conf && sysctl --system`,
        },
    ];
    if (hasSudo) {
        commands.push({
            label: 'Option 2 (single NOPASSWD sudoers rule for the proxy daemon):',
            command: `echo "$USER ALL=(ALL) NOPASSWD: ${process.execPath} ${ENTRY_SCRIPT} --__proxy *" | sudo tee /etc/sudoers.d/local-proxy && sudo chmod 0440 /etc/sudoers.d/local-proxy`,
        });
    }
    failSudoSetup(
        hasSudo
            ? `Binding port ${port} requires permission.`
            : `Binding port ${port} requires permission (and sudo is not installed).`,
        commands,
    );
}

function formatProxyInfo(action, health, port, previousMode, privileged) {
    return {
        action,
        ...(previousMode ? { previousMode } : {}),
        port,
        mode: health.mode,
        tld: health.tld,
        lanIp: health.lanIp ?? null,
        mdns: health.mdns ?? 'disabled',
        privileged: privileged ?? Boolean(health.privileged),
        pid: health.pid,
        logFile: PROXY_LOG_FILE,
    };
}

/**
 * Ensures the built-in local proxy is running with the requested mode/TLD.
 * Tries an unprivileged bind first; if the daemon exits with EXIT_EACCES (77),
 * retries with `sudo -n`. Never parses logs to detect permission or port conflicts.
 *
 * @param {'sslip'|'local'} mode
 * @param {string|null} lanIp
 * @param {{ port?: number }} [options]
 * @returns {Promise<{ action: 'reused'|'started'|'restarted', previousMode?: string, port: number, mode: string, tld: string, lanIp: string|null, mdns: string, privileged: boolean, pid: number, logFile: string }>}
 */
export async function ensureProxy(mode, lanIp, { port = 80 } = {}) {
    await ensureStateDir();
    const expectedTld = mode === 'sslip' ? `${lanIp}.sslip.io` : 'local';
    const expectedLanIp = mode === 'sslip' ? lanIp : null;

    let info;
    await withLock(PROXY_LOCK_DIR, async () => {
        const current = await probeProxy(port);
        const matches =
            current &&
            current.mode === mode &&
            current.tld === expectedTld &&
            (!expectedLanIp || current.lanIp === expectedLanIp);
        if (matches) {
            info = formatProxyInfo('reused', current, port);
            return;
        }

        const previousMode = current?.mode;
        if (current) {
            await stopProxy(current.pid, port);
        }

        const action = previousMode ? 'restarted' : 'started';
        const proxyArgs = buildProxyArgs(mode, expectedTld, lanIp, port);
        let result = await spawnAndWait(
            process.execPath,
            proxyArgs,
            port,
            expectedTld,
            mode,
        );
        if (result.ok) {
            info = formatProxyInfo(action, result.health, port, previousMode);
            return;
        }

        if (result.exitCode === EXIT_EACCES) {
            result = await spawnAndWait(
                'sudo',
                ['-n', process.execPath, ...proxyArgs],
                port,
                expectedTld,
                mode,
            );
            if (result.ok) {
                info = formatProxyInfo(
                    action,
                    result.health,
                    port,
                    previousMode,
                    true,
                );
                return;
            }
            if (result.spawnError?.code === 'ENOENT') {
                failPermissionSetup(port, { hasSudo: false });
            }
            if (result.exitCode === EXIT_EACCES || result.exitCode === 1) {
                const tail = await readLogTail(PROXY_LOG_FILE);
                if (
                    !tail ||
                    /password is required|a terminal is required|not allowed/i.test(
                        tail,
                    )
                ) {
                    failPermissionSetup(port);
                }
            }
        }

        if (result.exitCode === EXIT_EADDRINUSE) {
            echo(
                chalk.red(
                    `Port ${port} is already in use by another service (e.g. a Docker container or old portless proxy).`,
                ),
            );
            echo(chalk.cyan(`  Check with: lsof -ti tcp:${port}`));
            process.exit(1);
        }

        const tail = await readLogTail(PROXY_LOG_FILE);
        const reason = result.spawnError
            ? result.spawnError.message
            : `exit code ${result.exitCode ?? 'timeout'}`;
        echo(chalk.red(`Failed to start local proxy (${reason}).${tail}`));
        process.exit(1);
    });
    return info;
}
