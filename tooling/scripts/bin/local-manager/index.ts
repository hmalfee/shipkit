#!/usr/bin/env node
import { $, chalk, echo, path } from 'zx';

import type { ProxyInfo } from './proxy-client.ts';
import type { ProxyMode, SessionState } from './sessions.ts';

import { formatErrorStack } from '../../lib/errors.ts';
import { getWorkspaceRoot } from '../../lib/workspace.ts';
import { ensureProxy } from './proxy-client.ts';
import { pruneDeadRoutes, registerRoutes } from './routes.ts';
import {
    claimSession,
    cleanupSession,
    cleanupSessionSync,
} from './sessions.ts';
import {
    getLanIp,
    parseMode,
    shellQuote,
    toEnvKey,
    validateNames,
} from './utils.ts';
import {
    discoverWorkspacePackages,
    injectAppUrls,
    killStaleNextDev,
} from './workspace-urls.ts';

const tag = (label: string, color = chalk.gray) => color(label.padEnd(7));

function logProxyStatus(proxyInfo: ProxyInfo) {
    const modeDetail =
        proxyInfo.mode === 'sslip'
            ? `sslip (${proxyInfo.tld})`
            : proxyInfo.mdns === 'active'
              ? `local · mdns active (${proxyInfo.lanIp})`
              : proxyInfo.mdns === 'missing-avahi'
                ? `local · mdns off (missing avahi-utils)`
                : proxyInfo.mdns === 'daemon-stopped'
                  ? `local · mdns off (avahi-daemon stopped)`
                  : `local · loopback only`;
    const transition =
        proxyInfo.action === 'restarted' && proxyInfo.previousMode
            ? ` (${proxyInfo.previousMode} → ${proxyInfo.mode})`
            : '';
    const priv =
        proxyInfo.action === 'reused'
            ? ''
            : proxyInfo.privileged
              ? ' · sudo'
              : ' · unprivileged';
    const actionColor =
        proxyInfo.action === 'reused' ? chalk.gray : chalk.green;
    echo(
        `${tag('proxy', actionColor)}${proxyInfo.action} :${proxyInfo.port}${transition} · ${modeDetail}${priv}`,
    );
    if (proxyInfo.action !== 'reused') {
        const portSuffix = proxyInfo.port === 80 ? '' : `:${proxyInfo.port}`;
        const uiUrls = [`http://localhost${portSuffix}`];
        if (proxyInfo.mode === 'sslip') {
            uiUrls.push(`http://${proxyInfo.tld}${portSuffix}`);
        }
        echo(`${tag('ui')}${chalk.gray(uiUrls.join(' · '))}`);
        echo(`${tag('logs')}${chalk.gray(proxyInfo.logFile)}`);
    }
    if (proxyInfo.mdns === 'missing-avahi') {
        echo(
            `${tag('warn', chalk.yellow)}${chalk.yellow('avahi-publish-address not found — install with: sudo apt install avahi-utils (or your distro equivalent)')}`,
        );
    } else if (proxyInfo.mdns === 'daemon-stopped') {
        echo(
            `${tag('warn', chalk.yellow)}${chalk.yellow('avahi-daemon is not running — start it with: sudo systemctl enable --now avahi-daemon')}`,
        );
    }
}

function logRoute(
    hostname: string,
    port: number,
    envLabel: string,
    mode: ProxyMode,
    lanIp: string | null,
) {
    const lanNote =
        mode === 'sslip'
            ? chalk.gray('  [lan direct]')
            : lanIp
              ? chalk.gray('  [lan via mdns]')
              : '';
    echo(
        `${tag('route', chalk.blue)}${chalk.cyan(`http://${hostname}`)} ${chalk.gray('→')} 127.0.0.1:${port}  ${chalk.gray(`(${envLabel}=${port})`)}${lanNote}`,
    );
}

/**
 * Registers teardown for graceful signals and hard exits.
 *
 * Returns an idempotent `cleanup()` that runs the async teardown at most once
 * and hands every caller the same promise. The signal handlers and the
 * command's failure path all go through it, so whichever fires first does the
 * work and the others wait for it instead of killing the process mid-cleanup.
 */
function installCleanup(session: SessionState): () => Promise<void> {
    let started: Promise<void> | null = null;
    const cleanup = () =>
        (started ??= cleanupSession(session).then(() => {
            if (session.hostnames.length > 0) {
                echo(
                    `${tag('stop')}${chalk.gray(`removed ${session.hostnames.map((h) => `http://${h}`).join(', ')}`)}`,
                );
            }
        }));

    // Fallback for exits that skip the async path (uncaught exception, a bare
    // process.exit()). 'exit' fires synchronously, hence the *Sync helper.
    // It does not fire for deaths by signal, which is why the handlers below
    // must finish cleanup before re-raising.
    process.once('exit', () => {
        if (started) return;
        started = Promise.resolve();
        try {
            cleanupSessionSync(session);
        } catch {}
    });

    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        process.once(sig, () => {
            void cleanup().then(() => {
                // Our listener is consumed by now, so this takes the default
                // action and terminates the process.
                process.kill(process.pid, sig);
            });
        });
    }

    return cleanup;
}

/**
 * Entry point. Validates the environment, starts or reuses the built-in local
 * proxy, injects workspace URLs as environment variables, registers route(s)
 * in `routes.json`, and execs the user's command directly (receiving `PORT`
 * for zero/one name or one `<NAME>_PORT` per name for two or more).
 */
async function main() {
    // Internal daemon entrypoint so `index.ts` stays the sole bin entry.
    if (process.argv[2] === '--__proxy') {
        const { runProxy } = await import('./proxy.ts');
        await runProxy(process.argv.slice(3)).catch((err: unknown) => {
            echo(
                chalk.red(`local-proxy fatal error: ${formatErrorStack(err)}`),
            );
            process.exit(1);
        });
        return;
    }

    const {
        mode,
        names,
        persist,
        command: rawArgs,
    } = parseMode(process.argv.slice(2));
    validateNames(names);
    const multi = names.length > 1;
    // `--name` overrides the routing name derived from the package dir, so a
    // package running one independently-routed process doesn't collide under
    // the package name.
    const singleName = multi ? null : (names[0] ?? null);

    const rootDir = await getWorkspaceRoot();

    const lanIp = getLanIp();
    if (!lanIp) {
        if (mode === 'sslip') {
            echo(
                chalk.red(
                    '--sslip requires a LAN IP and none was detected on this machine.',
                ),
            );
            process.exit(1);
        }
        echo(
            chalk.yellow(
                'No LAN IP detected — .local URLs will only work on this machine.',
            ),
        );
    }

    const packages = await discoverWorkspacePackages(rootDir);
    const currentPkg = packages.find(
        (p) => path.resolve(p.dir) === path.resolve(process.cwd()),
    );
    const routeName = singleName ?? currentPkg?.shortName;

    // URL vars for every workspace package, plus any explicitly named routes.
    // `routeName` needs no separate add: it is either `singleName` (in
    // `names`) or `currentPkg.shortName` (in `packages`).
    const urlNames = new Set(packages.map((p) => p.shortName));
    for (const n of names) urlNames.add(n);
    injectAppUrls([...urlNames], mode, lanIp);

    process.env.NODE_OPTIONS = [
        process.env.NODE_OPTIONS,
        '--no-network-family-autoselection',
    ]
        .filter(Boolean)
        .join(' ');

    if (!rawArgs.length) {
        if (persist) {
            echo(chalk.yellow('--persist has no effect without a command.'));
        }
        echo(
            chalk.blue('Environment variables injected. No command provided.'),
        );
        return;
    }

    // Proxy is shared machine-wide — two sessions can't run different modes.
    // Check conflicts and register atomically under SESSIONS_LOCK_DIR so
    // parallel cold starts can't both slip through.
    const claim = await claimSession(mode);
    if (!claim.ok) {
        echo(
            chalk.red(
                `Another running dev session on this machine is in "${claim.conflictMode}" mode, ` +
                    `but this one requested "${mode}".\n` +
                    'The proxy is shared machine-wide and can only run one mode at a time.\n' +
                    `Stop the other session(s) first, or match their mode ` +
                    `(${claim.conflictMode === 'sslip' ? 'pass --sslip' : 'drop --sslip'}).`,
            ),
        );
        process.exit(1);
    }
    const { sessionFile } = claim;

    const proxyInfo = await ensureProxy(mode, lanIp);
    logProxyStatus(proxyInfo);
    const session: SessionState = {
        sessionFile,
        hostnames: [],
    };
    await pruneDeadRoutes();

    // Skip when any --name is given: likely docker sub-services, not Next.js —
    // concurrent invocations from the same dir shouldn't race the lock file.
    if (currentPkg && names.length === 0)
        await killStaleNextDev(currentPkg.dir);

    // `--persist` keeps the route alive after commands that exit quickly by
    // design (e.g. `docker compose up -d`): on success, chain `exec sleep
    // infinity` so the wrapped process stays alive; a failing command still
    // fails immediately.
    const command = persist
        ? [
              'sh',
              '-c',
              `${rawArgs.map(shellQuote).join(' ')} && exec sleep infinity`,
          ]
        : rawArgs;

    // Handlers go in *before* routes are registered so a failure partway
    // through registration still cleans up what was already registered.
    const cleanup = installCleanup(session);
    if (multi) {
        const entries = await registerRoutes(
            names,
            mode,
            lanIp,
            session.hostnames,
        );
        for (const { name, hostname, port } of entries) {
            const envKey = `${toEnvKey(name)}_PORT`;
            process.env[envKey] = String(port);
            logRoute(hostname, port, envKey, mode, lanIp);
        }
    } else if (routeName) {
        const [entry] = await registerRoutes(
            [routeName],
            mode,
            lanIp,
            session.hostnames,
        );
        if (!entry) {
            throw new Error(`Failed to register route for ${routeName}`);
        }
        const { hostname, port } = entry;
        process.env.PORT = String(port);
        process.env.HOST = '127.0.0.1';
        logRoute(hostname, port, 'PORT', mode, lanIp);
    }

    const persistNote = persist ? chalk.gray(' (persist)') : '';
    echo(`${tag('run')}${chalk.gray(rawArgs.join(' '))}${persistNote}`);

    try {
        await $({ stdio: 'inherit' })`${command}`;
    } catch (p) {
        // Finish (or join) teardown before exiting. On Ctrl+C the child dies
        // while a signal handler may still be mid-cleanup; exiting here
        // without waiting would cut it short and leak routes.
        await cleanup();
        if (p && typeof p === 'object') {
            if ('signal' in p && typeof p.signal === 'string' && p.signal) {
                process.kill(process.pid, p.signal as NodeJS.Signals);
                return;
            }
            if ('exitCode' in p && typeof p.exitCode === 'number') {
                process.exit(p.exitCode);
            }
        }
        process.exit(1);
    }
}

void main();
