#!/usr/bin/env node
import { defineCommand, runMain } from 'citty';

import { deploy } from './deploy.ts';
import { ensureApps } from './ensure-apps.ts';
import { ensureDb } from './ensure-db.ts';
import { ensureProject } from './ensure-project.ts';
import { stopProject } from './stop-project.ts';

function isStaging(stagingFlag: boolean | undefined): boolean {
    return Boolean(stagingFlag ?? process.env.GITHUB_REF_NAME === 'staging');
}

const ensureProjectCmd = defineCommand({
    meta: {
        name: 'ensure-project',
        description: 'Create or verify the Dokploy project',
    },
    args: {
        'project-dir': {
            type: 'string',
            description: 'Path to project directory',
        },
        staging: {
            type: 'boolean',
            description: 'Target staging environment',
        },
    },
    async run({ args }) {
        await ensureProject({
            projectDir: args['project-dir'],
            staging: isStaging(args.staging),
        });
    },
});

const ensureDbCmd = defineCommand({
    meta: {
        name: 'ensure-db',
        description:
            'Ensure required databases (Postgres, Redis, MongoDB) exist',
    },
    args: {
        project: {
            type: 'string',
            description: 'Dokploy project ID (required)',
            required: true,
        },
        postgres: {
            type: 'boolean',
            description: 'Ensure Postgres instance',
        },
        redis: {
            type: 'boolean',
            description: 'Ensure Redis instance',
        },
        mongodb: {
            type: 'boolean',
            description: 'Ensure MongoDB instance',
        },
        staging: {
            type: 'boolean',
            description: 'Target staging environment',
        },
    },
    async run({ args }) {
        await ensureDb({
            projectId: args.project,
            dbs: {
                postgres: args.postgres,
                redis: args.redis,
                mongodb: args.mongodb,
            },
            staging: isStaging(args.staging),
        });
    },
});

const ensureAppsCmd = defineCommand({
    meta: {
        name: 'ensure-apps',
        description: 'Ensure applications exist and are configured',
    },
    args: {
        project: {
            type: 'string',
            description: 'Dokploy project ID (required)',
            required: true,
        },
        'base-domain': {
            type: 'string',
            description: 'Base domain for applications',
        },
        'apps-dir': {
            type: 'string',
            description: 'Path to apps directory',
        },
        staging: {
            type: 'boolean',
            description: 'Target staging environment',
        },
    },
    async run({ args }) {
        await ensureApps({
            projectId: args.project,
            baseDomain: args['base-domain'],
            appsDir: args['apps-dir'],
            staging: isStaging(args.staging),
        });
    },
});

const deployCmd = defineCommand({
    meta: {
        name: 'deploy',
        description: 'Deploy an application image',
    },
    args: {
        'app-id': {
            type: 'string',
            description: 'Dokploy application ID (required)',
            required: true,
        },
        image: {
            type: 'string',
            description: 'Full Docker image reference (required)',
            required: true,
        },
        'env-file': {
            type: 'string',
            description: 'Path to env file (required)',
            required: true,
        },
        staging: {
            type: 'boolean',
            description: 'Target staging environment',
        },
    },
    async run({ args }) {
        await deploy({
            appId: args['app-id'],
            image: args.image,
            envFile: args['env-file'],
            staging: isStaging(args.staging),
        });
    },
});

const stopProjectCmd = defineCommand({
    meta: {
        name: 'stop-project',
        description: 'Stop all services in a Dokploy project',
    },
    args: {
        project: {
            type: 'string',
            description: 'Dokploy project ID (required)',
            required: true,
        },
        staging: {
            type: 'boolean',
            description: 'Target staging environment',
        },
    },
    async run({ args }) {
        await stopProject({
            projectId: args.project,
            staging: isStaging(args.staging),
        });
    },
});

const main = defineCommand({
    meta: {
        name: 'dokploy',
        description: 'Manage Dokploy infrastructure and deployments',
    },
    subCommands: {
        'ensure-project': ensureProjectCmd,
        'ensure-db': ensureDbCmd,
        'ensure-apps': ensureAppsCmd,
        deploy: deployCmd,
        'stop-project': stopProjectCmd,
    },
});

void runMain(main);
