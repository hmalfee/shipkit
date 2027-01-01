import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { chalk, echo, fs, path } from 'zx';

import type { ProxyMode } from './sessions.ts';

import { getErrorCode } from '../../lib/errors.ts';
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
} from './utils.ts';

const ENTRY_SCRIPT = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'index.ts',
);
function isProxyHealth(value: unknown): value is ProxyHealth {
    if (!value || typeof value !== 'object') return false;
    const obj = value as Record<string, unknown>;
    return (
        obj.ok === true &&
        typeof obj.mode === 'string' &&
        typeof obj.tld === 'string' &&
        (obj.lanIp === null || typeof obj.lanIp === 'string') &&
        typeof obj.pid === 'number' &&
        typeof obj.routeCount === 'number'
    );
}

interface ProxyHealth {
    ok: boolean;
    mode: string;
    tld: string;
    lanIp: string | null;
    mdns?: string;
    privileged?: boolean;
    pid: number;
    routeCount: number;
}

export interface ProxyInfo {
    action: 'reused' | 'started' | 'restarted';
    previousMode?: string;
    port: number;
    mode: string;
    tld: string;
    lanIp: string | null;
    mdns: string;
    privileged: boolean;
    pid: number;
    logFile: string;
}

const PROBE_TIMEOUT_MS = 500;
const START_TIMEOUT_MS = 5000;
const STOP_TIMEOUT_MS = 3000;

/** Queries the running proxy's health endpoint (`GET /` with `x-local-proxy-check: 1`). */
function probeProxy(port = 80): Promise<ProxyHealth | null> {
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
                        const data: unknown = JSON.parse(raw);
                        resolve(isProxyHealth(data) ? data : null);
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

async function sendSignal(pid: number, signal: NodeJS.Signals) {
    try {
        process.kill(pid, signal);
        return true;
    } catch (err) {
        const code = getErrorCode(err);
        if (code === 'ESRCH') return true;
        if (code === 'EPERM') {
            const res = await run`sudo -n kill -${signal} ${pid}`;
            return res.exitCode === 0;
        }
        return false;
    }
}

/** Stops the running proxy by PID and waits until the health endpoint stops responding. */
async function stopProxy(pid: number, port = 80) {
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
 * Spawns `index.ts --__proxy` (directly or via `sudo -n`) with a pre-opened user-owned
 * log file descriptor, and races healthcheck polling against early child exit.
 */
async function spawnAndWait(
    cmd: string,
    args: string[],
    port: number,
    expectedTld: string,
    expectedMode: ProxyMode,
): Promise<
    | { ok: true; health: ProxyHealth }
    | {
          ok: false;
          exitCode: number | null;
          spawnError?: NodeJS.ErrnoException;
      }
> {
    const logFd = fs.openSync(PROXY_LOG_FILE, 'w', 0o644);
    let exited = false;
    let exitCode: number | null = null;
    let spawnError: NodeJS.ErrnoException | undefined;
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
        if (health?.mode === expectedMode && health.tld === expectedTld) {
            return { ok: true, health };
        }
        await new Promise((r) => setTimeout(r, 100));
    }
    return { ok: false, exitCode };
}

function buildProxyArgs(
    mode: ProxyMode,
    tld: string,
    lanIp: string | null,
    port: number,
) {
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

function failPermissionSetup(port: number, { hasSudo = true } = {}) {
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

function formatProxyInfo(
    action: ProxyInfo['action'],
    health: ProxyHealth,
    port: number,
    previousMode?: string,
    privileged?: boolean,
): ProxyInfo {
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
 */
export async function ensureProxy(
    mode: ProxyMode,
    lanIp: string | null,
    { port = 80 }: { port?: number } = {},
): Promise<ProxyInfo> {
    await ensureStateDir();
    const expectedTld = mode === 'sslip' ? `${lanIp}.sslip.io` : 'local';
    const expectedLanIp = mode === 'sslip' ? lanIp : null;

    let info;
    await withLock(PROXY_LOCK_DIR, async () => {
        const current = await probeProxy(port);
        const matches =
            current?.mode === mode &&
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
    if (!info) {
        echo(chalk.red('Failed to start local proxy (no status returned).'));
        process.exit(1);
    }
    return info;
}
