#!/usr/bin/env node
import { defineCommand, runMain } from 'citty';
import { chalk, echo } from 'zx';

import { runAct } from './act.ts';
import {
    DEFAULT_DOKPLOY_PORT,
    DEFAULT_REGISTRY_UI_PORT,
    startSandbox,
    stopSandbox,
} from './sandbox.ts';

function parsePort(
    value: string | undefined,
    fallback: number,
    label: string,
): number {
    if (!value) return fallback;
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        echo(chalk.red(`Invalid ${label} "${value}" (expected 1-65535)`));
        process.exit(1);
    }
    return port;
}

/**
 * citty types `multiple: true` args as `string | undefined`, and at runtime
 * yields a single string when passed once or an array when repeated.
 */
function toStringArray(
    value: string | string[] | undefined,
): string[] | undefined {
    if (value === undefined) return undefined;
    return Array.isArray(value) ? value : [value];
}

const startCmd = defineCommand({
    meta: {
        name: 'start',
        description:
            'Start the sandbox (Dokploy server instance; builds the runner image)',
    },
    args: {
        'dokploy-port': {
            type: 'string',
            description: 'Dokploy web/API port on host',
            default: String(DEFAULT_DOKPLOY_PORT),
        },
        'registry-ui-port': {
            type: 'string',
            description: 'Docker registry UI port on host',
            default: String(DEFAULT_REGISTRY_UI_PORT),
        },
        clean: {
            type: 'boolean',
            description: 'Reset Dokploy instance state before start',
        },
    },
    async run({ args }) {
        const dokployPort = parsePort(
            args['dokploy-port'] ?? process.env.DOKPLOY_PORT,
            DEFAULT_DOKPLOY_PORT,
            'Dokploy port',
        );
        const registryUiPort = parsePort(
            args['registry-ui-port'] ?? process.env.REGISTRY_UI_PORT,
            DEFAULT_REGISTRY_UI_PORT,
            'registry UI port',
        );
        if (dokployPort === registryUiPort) {
            echo(
                chalk.red(
                    `Dokploy port and registry UI port are both ${dokployPort}; they must differ`,
                ),
            );
            process.exit(1);
        }
        await startSandbox({
            port: dokployPort,
            registryUiPort,
            clean: Boolean(args.clean),
        });
    },
});

const stopCmd = defineCommand({
    meta: {
        name: 'stop',
        description: 'Stop the sandbox',
    },
    args: {
        rm: {
            type: 'boolean',
            description: 'Remove containers and network (volumes kept)',
        },
    },
    async run({ args }) {
        await stopSandbox({ rm: Boolean(args.rm) });
    },
});

const runActCmd = defineCommand({
    meta: {
        name: 'run-act',
        description:
            'Run a GitHub Actions workflow in an ephemeral runner container against Dokploy',
    },
    args: {
        workflow: {
            type: 'positional',
            description:
                'Workflow name without .yml (omit to choose interactively)',
            required: false,
        },
        ref: {
            type: 'string',
            description: 'Branch name to simulate (e.g. staging)',
        },
        event: {
            type: 'string',
            description: 'GitHub event',
            default: 'workflow_dispatch',
        },
        'disable-actions-cache': {
            type: 'boolean',
            description:
                "Don't start the cache server (actions/cache steps become no-ops)",
        },
        'env-from': {
            type: 'string',
            description: 'Load extra env vars from file (repeatable)',
            multiple: true,
        },
        'secrets-from': {
            type: 'string',
            description: 'Load extra secrets from file (repeatable)',
            multiple: true,
        },
        'secrets-from-apps-env': {
            type: 'boolean',
            description: 'Load secrets from apps/*/.env',
        },
        env: {
            type: 'string',
            description: 'Set individual env var (repeatable)',
            multiple: true,
        },
        secret: {
            type: 'string',
            description: 'Set individual secret (repeatable)',
            multiple: true,
        },
    },
    async run({ args }) {
        await runAct(args.workflow, {
            ref: args.ref,
            event: args.event,
            disableActionsCache: args['disable-actions-cache'],
            envFiles: toStringArray(args['env-from']),
            secretsFiles: toStringArray(args['secrets-from']),
            appsEnv: args['secrets-from-apps-env'],
            env: toStringArray(args.env),
            secrets: toStringArray(args.secret),
        });
    },
});

const main = defineCommand({
    meta: {
        name: 'sandbox',
        description: 'Manage the local Dokploy sandbox environment',
    },
    subCommands: {
        start: startCmd,
        stop: stopCmd,
        'run-act': runActCmd,
    },
});

void runMain(main);
