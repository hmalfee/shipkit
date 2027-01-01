import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

import { chalk, echo } from 'zx';

import type { ChildProcess } from 'node:child_process';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

import { formatError, getErrorCode } from '../../lib/errors.ts';
import { isLiveRouteEntry } from './routes.ts';
import {
    isLoopbackAddress,
    isStatusHost,
    renderStatusHtml,
} from './status-ui.ts';
import {
    EXIT_EACCES,
    EXIT_EADDRINUSE,
    fixOwnership,
    HEALTH_HEADER,
    isAlivePid,
} from './utils.ts';

const IDLE_INTERVAL_MS = 2000;
const IDLE_TICKS_TO_EXIT = 2;
const RELOAD_DEBOUNCE_MS = 50;
const CONNECT_TIMEOUT_MS = 5000;

interface LiveRoute {
    port: number;
    pid: number;
}

interface ProxyOptions {
    stateDir: string;
    mode: string;
    tld: string;
    lanIp: string | null;
    port: number;
    idleExit: boolean;
}

function parseArgs(argv: string[]): ProxyOptions {
    const opts: {
        stateDir: string | null;
        mode: string;
        tld: string;
        lanIp: string | null;
        port: number;
        idleExit: boolean;
    } = {
        stateDir: null,
        mode: 'local',
        tld: 'local',
        lanIp: null,
        port: 80,
        idleExit: true,
    };
    for (let i = 0; i < argv.length; i++) {
        const flag = argv[i];
        if (flag === '--state-dir') opts.stateDir = argv[++i] ?? null;
        else if (flag === '--mode') opts.mode = argv[++i] ?? '';
        else if (flag === '--tld') opts.tld = argv[++i] ?? '';
        else if (flag === '--lan-ip') {
            const val = argv[++i];
            opts.lanIp = val && val.length > 0 ? val : null;
        } else if (flag === '--port')
            opts.port = Number.parseInt(argv[++i] ?? '', 10);
        else if (flag === '--no-idle-exit') opts.idleExit = false;
    }
    if (opts.mode !== 'local' && opts.mode !== 'sslip') {
        echo(chalk.red(`proxy: invalid --mode: ${opts.mode}`));
        process.exit(1);
    }
    if (!opts.stateDir || !path.isAbsolute(opts.stateDir)) {
        echo(chalk.red('proxy: --state-dir must be an absolute path'));
        process.exit(1);
    }
    if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
        echo(chalk.red(`proxy: invalid --port: ${opts.port}`));
        process.exit(1);
    }
    return { ...opts, stateDir: opts.stateDir };
}

/** Extracts lowercase hostname from a Host header, stripping any trailing :port. */
function normalizeHost(rawHost: string | undefined): string {
    if (!rawHost) return '';
    const trimmed = String(rawHost).trim().toLowerCase();
    if (trimmed.startsWith('[')) {
        const end = trimmed.indexOf(']');
        return end === -1 ? trimmed : trimmed.slice(0, end + 1);
    }
    const colon = trimmed.indexOf(':');
    return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

/** Connects once to a single loopback family. */
function connectFamily(host: string, port: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const sock = net.connect({ host, port });
        let settled = false;
        const done = (err: unknown) => {
            if (settled) return;
            settled = true;
            sock.setTimeout(0);
            sock.removeListener('connect', onConnect);
            sock.removeListener('error', onError);
            sock.removeListener('timeout', onTimeout);
            if (err) {
                sock.destroy();
                reject(
                    err instanceof Error
                        ? err
                        : new Error(
                              typeof err === 'string' ? err : formatErr(err),
                          ),
                );
            } else {
                resolve(sock);
            }
        };
        const onConnect = () => done(null);
        const onError = (err: unknown) => done(err);
        const onTimeout = () =>
            done(
                Object.assign(new Error('Upstream connect timeout'), {
                    code: 'ETIMEDOUT',
                }),
            );
        sock.setTimeout(CONNECT_TIMEOUT_MS);
        sock.once('connect', onConnect);
        sock.once('error', onError);
        sock.once('timeout', onTimeout);
    });
}

/**
 * Connects to a loopback upstream port, trying IPv4 first and falling back to
 * IPv6 on ECONNREFUSED. Immune to `--no-network-family-autoselection` and
 * safe to await before piping request bodies or HTTP upgrades.
 */
function formatErr(err: unknown): string {
    const code = getErrorCode(err);
    if (typeof code === 'string' && code) return code;
    if (err && typeof err === 'object' && 'message' in err) {
        if (typeof err.message === 'string' && err.message) return err.message;
    }
    return 'error';
}

async function connectLoopback(port: number): Promise<net.Socket> {
    try {
        return await connectFamily('127.0.0.1', port);
    } catch (err) {
        if (getErrorCode(err) === 'ECONNREFUSED') {
            try {
                return await connectFamily('::1', port);
            } catch (v6Err) {
                const v6Code = getErrorCode(v6Err);
                if (
                    v6Code === 'EADDRNOTAVAIL' ||
                    v6Code === 'EAFNOSUPPORT' ||
                    v6Code === 'ENETUNREACH'
                ) {
                    throw err;
                }
                throw v6Err;
            }
        }
        throw err;
    }
}

function acceptsHtml(req: IncomingMessage): boolean {
    return (
        req.method === 'GET' &&
        /text\/html/i.test(String(req.headers.accept ?? ''))
    );
}

function sendNotFound(
    res: ServerResponse,
    hostname: string,
    routes: Map<string, LiveRoute>,
    opts: ProxyOptions,
) {
    const list = [...routes.entries()]
        .map(([h, r]) => `  - http://${h} -> :${r.port}`)
        .join('\n');
    const uiHost = opts.mode === 'sslip' ? opts.tld : 'localhost';
    const uiUrl =
        opts.port === 80 ? `http://${uiHost}` : `http://${uiHost}:${opts.port}`;
    const body = list
        ? `No route registered for "${hostname}".\n\nActive routes:\n${list}\n\nStatus UI: ${uiUrl}\n`
        : `No route registered for "${hostname}".\n\nNo active routes.\n\nStatus UI: ${uiUrl}\n`;
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(body);
}

function sendBadGateway(
    res: ServerResponse,
    hostname: string,
    port: number,
    err: unknown,
) {
    if (res.headersSent) {
        res.destroy();
        return;
    }
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(
        `Bad Gateway: could not connect to "${hostname}" on port ${port} (${formatErr(err)}).\n`,
    );
}

function buildForwardedFor(req: IncomingMessage): string {
    const prior = req.headers['x-forwarded-for'];
    const priorStr = Array.isArray(prior) ? prior.join(', ') : prior;
    const remote = req.socket?.remoteAddress ?? '';
    if (priorStr && remote) return `${priorStr}, ${remote}`;
    return priorStr && priorStr.length > 0 ? priorStr : remote;
}

function log(level: string, message: string) {
    const line = `[${new Date().toISOString()}] [${level}] ${message}`;
    echo(line);
}

function detectMdnsStatus(mode: string, lanIp: string | null) {
    if (mode !== 'local') return 'disabled';
    if (!lanIp) return 'no-lan-ip';
    const res = spawnSync('avahi-publish-address', ['--help'], {
        stdio: 'ignore',
        timeout: 1000,
    });
    if (getErrorCode(res.error) === 'ENOENT') return 'missing-avahi';
    if (
        process.platform === 'linux' &&
        !fs.existsSync('/run/avahi-daemon/socket') &&
        !fs.existsSync('/var/run/avahi-daemon/socket')
    ) {
        return 'daemon-stopped';
    }
    return 'active';
}

function formatRouteDiff(
    prev: Map<string, LiveRoute>,
    next: Map<string, LiveRoute>,
) {
    const changes: string[] = [];
    for (const [hostname, entry] of next.entries()) {
        const prior = prev.get(hostname);
        if (!prior) {
            changes.push(
                `+ route http://${hostname} -> :${entry.port} (pid ${entry.pid ?? 'none'})`,
            );
        } else if (prior.port !== entry.port || prior.pid !== entry.pid) {
            changes.push(
                `~ route http://${hostname} :${prior.port} -> :${entry.port} (pid ${entry.pid ?? 'none'})`,
            );
        }
    }
    for (const [hostname, prior] of prev.entries()) {
        if (!next.has(hostname)) {
            changes.push(`- route http://${hostname} (was :${prior.port})`);
        }
    }
    return changes;
}

function createMdnsManager(lanIp: string | null) {
    const publishers = new Map<string, ChildProcess>();
    let missingWarned = false;
    let daemonWarned = false;

    const stopOne = (hostname: string) => {
        const child = publishers.get(hostname);
        if (!child) return;
        publishers.delete(hostname);
        try {
            child.kill('SIGTERM');
        } catch {}
        log('info', `mdns - ${hostname}`);
    };

    const startOne = (hostname: string) => {
        if (!lanIp || publishers.has(hostname)) return;
        const fqdn = hostname.endsWith('.local')
            ? hostname
            : `${hostname}.local`;
        const child = spawn('avahi-publish-address', ['-R', fqdn, lanIp], {
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
            const msg = chunk.toString().trim();
            log('warn', `mdns ${fqdn}: ${msg}`);
            if (!daemonWarned && /daemon not running/i.test(msg)) {
                daemonWarned = true;
                log(
                    'warn',
                    'avahi-daemon is not running — start it with: sudo systemctl enable --now avahi-daemon',
                );
            }
        });
        child.on('error', (err) => {
            publishers.delete(hostname);
            if (getErrorCode(err) === 'ENOENT') {
                if (!missingWarned) {
                    missingWarned = true;
                    log(
                        'warn',
                        'avahi-publish-address not found — .local mDNS publishing disabled. Install avahi-utils to enable it.',
                    );
                }
            } else {
                log('warn', `mdns ${fqdn}: ${err.message}`);
            }
        });
        child.on('exit', () => {
            if (publishers.get(hostname) === child) publishers.delete(hostname);
        });
        child.unref?.();
        publishers.set(hostname, child);
        log('info', `mdns + ${fqdn} -> ${lanIp}`);
    };

    return {
        sync(activeHostnames: Set<string>) {
            if (!lanIp || missingWarned) return;
            for (const h of publishers.keys()) {
                if (!activeHostnames.has(h)) stopOne(h);
            }
            for (const h of activeHostnames) {
                if (!publishers.has(h)) startOne(h);
            }
        },
        stopAll() {
            for (const h of publishers.keys()) stopOne(h);
        },
    };
}

function listenWithDualStackFallback(
    server: Server,
    port: number,
): Promise<string> {
    return new Promise((resolve, reject) => {
        const tryBind = (
            host: string,
            ipv6Only: boolean | undefined,
            canFallback: boolean,
        ) => {
            const onError = (err: NodeJS.ErrnoException) => {
                server.removeListener('listening', onListening);
                if (
                    canFallback &&
                    (err.code === 'EAFNOSUPPORT' ||
                        err.code === 'EADDRNOTAVAIL' ||
                        err.code === 'EINVAL')
                ) {
                    tryBind('0.0.0.0', undefined, false);
                    return;
                }
                reject(
                    err instanceof Error
                        ? err
                        : new Error(
                              typeof err === 'string' ? err : formatErr(err),
                          ),
                );
            };
            const onListening = () => {
                server.removeListener('error', onError);
                resolve(host);
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(
                ipv6Only === undefined
                    ? { port, host }
                    : { port, host, ipv6Only },
            );
        };
        tryBind('::', false, true);
    });
}

function readLiveRoutes(routesPath: string): Map<string, LiveRoute> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(fs.readFileSync(routesPath, 'utf8'));
    } catch {
        return new Map();
    }
    const map = new Map<string, LiveRoute>();
    if (!parsed || typeof parsed !== 'object') return map;
    for (const [hostname, rawEntry] of Object.entries(parsed)) {
        if (isLiveRouteEntry(rawEntry)) {
            map.set(hostname.toLowerCase(), {
                port: rawEntry.port,
                pid: rawEntry.pid,
            });
        }
    }
    return map;
}

function hasLiveSession(sessionsDir: string): boolean {
    let files;
    try {
        files = fs.readdirSync(sessionsDir);
    } catch {
        return false;
    }
    for (const f of files) {
        try {
            const data: unknown = JSON.parse(
                fs.readFileSync(path.join(sessionsDir, f), 'utf8'),
            );
            if (
                data &&
                typeof data === 'object' &&
                'pid' in data &&
                isAlivePid(data.pid)
            ) {
                return true;
            }
        } catch {}
    }
    return false;
}

/**
 * Runs the HTTP/SSE/WebSocket reverse proxy daemon until signalled or idle.
 * Invoked via `index.ts --__proxy ...`.
 */
export async function runProxy(argv: string[]) {
    const opts = parseArgs(argv);
    const routesPath = path.join(opts.stateDir, 'routes.json');
    const sessionsDir = path.join(opts.stateDir, 'sessions');
    const pidPath = path.join(opts.stateDir, 'proxy.pid');

    const mdnsStatus = detectMdnsStatus(opts.mode, opts.lanIp);
    const mdns = mdnsStatus === 'active' ? createMdnsManager(opts.lanIp) : null;
    let routes = readLiveRoutes(routesPath);
    for (const [hostname, entry] of routes.entries()) {
        log(
            'info',
            `+ route http://${hostname} -> :${entry.port} (pid ${entry.pid ?? 'none'})`,
        );
    }
    mdns?.sync(new Set(routes.keys()));

    const sseClients = new Set<ServerResponse>();
    const buildStatusPayload = () => ({
        proxy: {
            port: opts.port,
            mode: opts.mode,
            tld: opts.tld,
            lanIp: opts.lanIp,
            mdns: mdnsStatus,
        },
        routes: [...routes.entries()]
            .map(([hostname, entry]) => ({
                hostname,
                url: `http://${hostname}${opts.port === 80 ? '' : `:${opts.port}`}`,
                port: entry.port,
            }))
            .sort((a, b) => a.hostname.localeCompare(b.hostname)),
    });

    const broadcastStatus = () => {
        if (!sseClients.size) return;
        const frame = `data: ${JSON.stringify(buildStatusPayload())}\n\n`;
        for (const client of sseClients) {
            if (client.destroyed || client.writableEnded) {
                sseClients.delete(client);
                continue;
            }
            try {
                client.write(frame);
            } catch {
                sseClients.delete(client);
            }
        }
    };

    const serveStatusEndpoint = (
        res: ServerResponse,
        reqPath: string,
        notFoundHost?: string,
    ) => {
        if (reqPath === '/__status') {
            const body = JSON.stringify(buildStatusPayload());
            res.writeHead(200, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
                'content-length': Buffer.byteLength(body),
            });
            res.end(body);
            return true;
        }
        if (reqPath === '/__events') {
            res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache, no-transform',
                connection: 'keep-alive',
            });
            res.flushHeaders?.();
            sseClients.add(res);
            res.write(`data: ${JSON.stringify(buildStatusPayload())}\n\n`);
            const onClose = () => sseClients.delete(res);
            res.on('close', onClose);
            res.on('error', onClose);
            return true;
        }
        if (reqPath === '/favicon.ico') {
            res.writeHead(204);
            res.end();
            return true;
        }
        if (notFoundHost !== undefined) {
            res.writeHead(404, {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'no-store',
            });
            res.end(
                renderStatusHtml({
                    initialData: buildStatusPayload(),
                    notFoundHost,
                }),
            );
            return true;
        }
        return false;
    };

    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    const reloadRoutes = () => {
        const next = readLiveRoutes(routesPath);
        for (const msg of formatRouteDiff(routes, next)) log('info', msg);
        routes = next;
        mdns?.sync(new Set(routes.keys()));
        broadcastStatus();
    };

    const server = http.createServer((req, res) => {
        void handleRequest(req, res);
    });

    const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
        if (
            req.method === 'GET' &&
            req.url === '/' &&
            req.headers[HEALTH_HEADER] === '1'
        ) {
            const payload = JSON.stringify({
                ok: true,
                mode: opts.mode,
                tld: opts.tld,
                lanIp: opts.lanIp,
                mdns: mdnsStatus,
                privileged: process.getuid?.() === 0,
                pid: process.pid,
                routeCount: routes.size,
            });
            res.writeHead(200, {
                'content-type': 'application/json; charset=utf-8',
                'content-length': Buffer.byteLength(payload),
            });
            res.end(payload);
            return;
        }

        const hostname = normalizeHost(req.headers.host);
        const reqPath = (req.url ?? '/').split('?')[0];
        const isLoopbackUiHost = isStatusHost(hostname);
        const isRootDomainUiHost =
            (opts.mode === 'sslip' && hostname === opts.tld.toLowerCase()) ||
            (opts.lanIp && hostname === opts.lanIp);
        if (isLoopbackUiHost || isRootDomainUiHost) {
            if (
                isLoopbackUiHost &&
                !isLoopbackAddress(req.socket?.remoteAddress)
            ) {
                res.writeHead(403, {
                    'content-type': 'text/plain; charset=utf-8',
                });
                res.end('Status UI is only available from localhost.\n');
                return;
            }
            if (req.method === 'GET' && reqPath === '/') {
                res.writeHead(200, {
                    'content-type': 'text/html; charset=utf-8',
                    'cache-control': 'no-store',
                });
                res.end(
                    renderStatusHtml({
                        initialData: buildStatusPayload(),
                    }),
                );
                return;
            }
            if (
                req.method === 'GET' &&
                serveStatusEndpoint(res, reqPath ?? '/')
            ) {
                return;
            }
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Not found.\n');
            return;
        }

        const route = routes.get(hostname);
        if (!route) {
            if (
                req.method === 'GET' &&
                (reqPath === '/__status' ||
                    reqPath === '/__events' ||
                    reqPath === '/favicon.ico')
            ) {
                serveStatusEndpoint(res, reqPath);
                return;
            }
            log(
                'warn',
                `404 ${req.method} ${hostname || '<no-host>'}${req.url}`,
            );
            if (acceptsHtml(req)) {
                serveStatusEndpoint(
                    res,
                    reqPath ?? '/',
                    hostname || '<no-host>',
                );
                return;
            }
            sendNotFound(res, hostname, routes, opts);
            return;
        }

        req.pause();
        let sock;
        try {
            sock = await connectLoopback(route.port);
        } catch (err) {
            log(
                'error',
                `502 ${req.method} ${hostname}${req.url} -> :${route.port} (${formatErr(err)})`,
            );
            sendBadGateway(res, hostname, route.port, err);
            req.resume();
            return;
        }
        if (res.destroyed || res.writableEnded) {
            sock.destroy();
            req.resume();
            return;
        }

        const headers = { ...req.headers };
        headers['x-forwarded-host'] = req.headers.host ?? hostname;
        headers['x-forwarded-proto'] = 'http';
        const xff = buildForwardedFor(req);
        if (xff) headers['x-forwarded-for'] = xff;

        const upstreamReq = http.request(
            {
                method: req.method,
                path: req.url,
                headers,
                agent: false,
                createConnection: () => sock,
                hostname: '127.0.0.1',
                port: route.port,
            },
            (upstreamRes) => {
                if (res.headersSent) {
                    upstreamRes.destroy();
                    return;
                }
                res.writeHead(
                    upstreamRes.statusCode ?? 502,
                    upstreamRes.headers,
                );
                upstreamRes.pipe(res);
                upstreamRes.on('error', () => res.destroy());
            },
        );
        upstreamReq.setTimeout(0);

        upstreamReq.on('error', (err) => {
            log(
                'error',
                `502 ${req.method} ${hostname}${req.url} -> :${route.port} (${formatErr(err)})`,
            );
            sendBadGateway(res, hostname, route.port, err);
        });
        req.on('aborted', () => upstreamReq.destroy());
        res.on('close', () => {
            if (!res.writableEnded) upstreamReq.destroy();
        });

        req.pipe(upstreamReq);
        req.resume();
    };

    // Long-lived SSE streams and slow Next.js dev compiles must not hit Node's 5m default.
    server.requestTimeout = 0;
    server.headersTimeout = 60_000;

    server.on('clientError', (err, socket) => {
        if (getErrorCode(err) === 'ECONNRESET' || !socket.writable) {
            socket.destroy();
            return;
        }
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });

    server.on('upgrade', (req, socket, head) => {
        void handleUpgrade(req, socket, head);
    });

    const handleUpgrade = async (
        req: IncomingMessage,
        socket: Duplex,
        head: Buffer,
    ) => {
        const hostname = normalizeHost(req.headers.host);
        const route = routes.get(hostname);
        if (!route) {
            log('warn', `404 WS ${hostname || '<no-host>'}${req.url}`);
            socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
            return;
        }

        socket.pause();
        const ignoreEarlyError = () => undefined;
        socket.on('error', ignoreEarlyError);

        let upstream;
        try {
            upstream = await connectLoopback(route.port);
        } catch (err) {
            log(
                'error',
                `502 WS ${hostname}${req.url} -> :${route.port} (${formatErr(err)})`,
            );
            if (socket.writable) socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            else socket.destroy();
            return;
        }
        if (socket.destroyed) {
            upstream.destroy();
            return;
        }

        const destroyBoth = () => {
            if (!socket.destroyed) socket.destroy();
            if (!upstream.destroyed) upstream.destroy();
        };
        socket.removeListener('error', ignoreEarlyError);
        upstream.on('error', destroyBoth);
        socket.on('error', destroyBoth);
        upstream.on('close', () => {
            if (!socket.destroyed) socket.destroy();
        });
        socket.on('close', () => {
            if (!upstream.destroyed) upstream.destroy();
        });

        let rawReq = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
        const xff = buildForwardedFor(req);
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
            const key = req.rawHeaders[i];
            if (!key) continue;
            const lower = key.toLowerCase();
            if (
                lower === 'x-forwarded-host' ||
                lower === 'x-forwarded-proto' ||
                (xff && lower === 'x-forwarded-for')
            ) {
                continue;
            }
            rawReq += `${key}: ${req.rawHeaders[i + 1] ?? ''}\r\n`;
        }
        rawReq += `x-forwarded-host: ${req.headers.host ?? hostname}\r\n`;
        rawReq += 'x-forwarded-proto: http\r\n';
        if (xff) rawReq += `x-forwarded-for: ${xff}\r\n`;
        rawReq += '\r\n';
        upstream.write(rawReq);
        if (head?.length) upstream.write(head);

        upstream.pipe(socket);
        socket.pipe(upstream);
        socket.resume();
    };

    let bindHost;
    try {
        bindHost = await listenWithDualStackFallback(server, opts.port);
    } catch (err) {
        const code = getErrorCode(err);
        if (code === 'EACCES') {
            echo(chalk.red(`Permission denied binding port ${opts.port}.`));
            process.exit(EXIT_EACCES);
        }
        if (code === 'EADDRINUSE') {
            echo(chalk.red(`Port ${opts.port} is already in use.`));
            process.exit(EXIT_EADDRINUSE);
        }
        echo(
            chalk.red(
                `Proxy failed to bind port ${opts.port}: ${formatError(err)}`,
            ),
        );
        process.exit(1);
    }

    try {
        fs.writeFileSync(pidPath, String(process.pid), { mode: 0o644 });
        fixOwnership(pidPath);
    } catch {}

    const lanSuffix = opts.lanIp ? `, lan=${opts.lanIp}` : '';
    log(
        'info',
        `listening on ${bindHost}:${opts.port} (pid=${process.pid}, mode=${opts.mode}, tld=${opts.tld}${lanSuffix}, mdns=${mdnsStatus}, privileged=${process.getuid?.() === 0}, state=${opts.stateDir})`,
    );
    if (mdnsStatus === 'missing-avahi') {
        log(
            'warn',
            'avahi-publish-address not found — install with: sudo apt install avahi-utils (or your distro equivalent).',
        );
    } else if (mdnsStatus === 'daemon-stopped') {
        log(
            'warn',
            'avahi-daemon is not running — start it with: sudo systemctl enable --now avahi-daemon',
        );
    }

    let watcher: ReturnType<typeof fs.watch> | null = null;
    try {
        watcher = fs.watch(opts.stateDir, (_event, filename) => {
            if (filename && filename !== 'routes.json') return;
            if (reloadTimer) clearTimeout(reloadTimer);
            reloadTimer = setTimeout(reloadRoutes, RELOAD_DEBOUNCE_MS);
        });
    } catch (err) {
        log('warn', `fs.watch unavailable: ${formatError(err)}`);
    }

    // Keep open status UI streams refreshed if PIDs exit without removing files.
    const statusHeartbeat = setInterval(() => {
        if (!sseClients.size) return;
        const next = readLiveRoutes(routesPath);
        const diffs = formatRouteDiff(routes, next);
        if (diffs.length) {
            for (const msg of diffs) log('info', msg);
            routes = next;
            mdns?.sync(new Set(routes.keys()));
            broadcastStatus();
        }
    }, 2000);
    statusHeartbeat.unref?.();

    let shuttingDown = false;
    let idleTimer: ReturnType<typeof setInterval> | null = null;
    const shutdown = (reason: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        log('info', `shutting down (${reason})`);
        if (idleTimer) clearInterval(idleTimer);
        if (reloadTimer) clearTimeout(reloadTimer);
        clearInterval(statusHeartbeat);
        watcher?.close();
        for (const client of sseClients) client.end();
        sseClients.clear();
        mdns?.stopAll();
        try {
            fs.unlinkSync(pidPath);
        } catch {}
        server.closeAllConnections?.();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 1000).unref();
    };

    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));

    if (opts.idleExit) {
        let emptyTicks = 0;
        idleTimer = setInterval(() => {
            if (hasLiveSession(sessionsDir)) {
                emptyTicks = 0;
                return;
            }
            emptyTicks++;
            if (emptyTicks >= IDLE_TICKS_TO_EXIT)
                shutdown('no active sessions');
        }, IDLE_INTERVAL_MS);
        idleTimer.unref?.();
    }
}
