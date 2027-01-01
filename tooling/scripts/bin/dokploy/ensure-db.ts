import { randomBytes } from 'node:crypto';

import { chalk, echo } from 'zx';

import type {
    DokployDatabase,
    DokployDatabaseRecord,
    DokployDatabaseSearch,
    DokployProject,
} from '../../lib/dokploy/responses.ts';

import { dokploy as dp } from '../../lib/dokploy/index.ts';
import { appendGeneratedVars, requireEnvironmentId } from './utils.ts';

const rndPass = () => randomBytes(16).toString('hex');

function requireField(
    label: string,
    db: DokployDatabase,
    fields: Array<keyof DokployDatabase>,
): string {
    for (const field of fields) {
        const value = db[field];
        if (typeof value === 'string' && value.length > 0) return value;
    }
    echo(
        chalk.red(
            `${label} response is missing required field (${fields.join(' or ')}).`,
        ),
    );
    process.exit(1);
}

async function waitUntilRunning<T extends { applicationStatus?: string }>(
    fetchFn: (id: string) => Promise<T>,
    id: string,
    label: string,
    interval = 4000,
    timeout = 180000,
): Promise<T> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const record = await fetchFn(id);
        if (
            record.applicationStatus === 'running' ||
            record.applicationStatus === 'done'
        ) {
            return record;
        }
        if (record.applicationStatus === 'error') {
            echo(chalk.red(`${label} entered error state`));
            process.exit(1);
        }
        await new Promise((r) => setTimeout(r, interval));
    }
    echo(
        chalk.red(
            `Timed out (${timeout / 1000}s) waiting for ${label} to be running`,
        ),
    );
    process.exit(1);
}

// Everything that differs between Postgres / Redis / MongoDB lives here;
// the create-or-reuse-then-wait-then-read flow below is fully shared.
const DB_TYPES = {
    postgres: {
        label: 'Postgres',
        idField: 'postgresId' as const,
        search: (projectId: string) =>
            dp.postgres.Search({
                query: { projectId },
            }) as Promise<DokployDatabaseSearch<'postgresId'>>,
        create: (envId: string) =>
            dp.postgres.Create({
                body: {
                    name: 'postgres',
                    databaseName: 'app',
                    databaseUser: 'app',
                    databasePassword: rndPass(),
                    environmentId: envId,
                },
            }) as Promise<DokployDatabaseRecord<'postgresId'>>,
        deploy: (id: string) =>
            dp.postgres.Deploy({ body: { postgresId: id } }),
        one: (id: string) =>
            dp.postgres.One({
                query: { postgresId: id },
            }) as Promise<DokployDatabaseRecord<'postgresId'>>,
        buildEnvLines: (db: DokployDatabase) => {
            const appName = requireField('Postgres', db, ['appName']);
            const user = requireField('Postgres', db, ['databaseUser']);
            const password = requireField('Postgres', db, ['databasePassword']);
            const databaseName = requireField('Postgres', db, ['databaseName']);
            return [
                `POSTGRES_APP_NAME=${appName}`,
                `POSTGRES_USER=${user}`,
                `POSTGRES_PASSWORD=${password}`,
                `POSTGRES_DB=${databaseName}`,
                `POSTGRES_URL=postgresql://${user}:${password}@${appName}:5432/${databaseName}`,
            ];
        },
    },
    redis: {
        label: 'Redis',
        idField: 'redisId' as const,
        search: (projectId: string) =>
            dp.redis.Search({
                query: { projectId },
            }) as Promise<DokployDatabaseSearch<'redisId'>>,
        create: (envId: string) =>
            dp.redis.Create({
                body: {
                    name: 'redis',
                    databasePassword: rndPass(),
                    environmentId: envId,
                },
            }) as Promise<DokployDatabaseRecord<'redisId'>>,
        deploy: (id: string) => dp.redis.Deploy({ body: { redisId: id } }),
        one: (id: string) =>
            dp.redis.One({
                query: { redisId: id },
            }) as Promise<DokployDatabaseRecord<'redisId'>>,
        buildEnvLines: (db: DokployDatabase) => {
            const appName = requireField('Redis', db, ['appName']);
            const password = requireField('Redis', db, [
                'databasePassword',
                'password',
            ]);
            return [`REDIS_URL=redis://default:${password}@${appName}:6379`];
        },
    },
    mongodb: {
        label: 'MongoDB',
        idField: 'mongoId' as const,
        search: (projectId: string) =>
            dp.mongo.Search({
                query: { projectId },
            }) as Promise<DokployDatabaseSearch<'mongoId'>>,
        create: (envId: string) =>
            dp.mongo.Create({
                body: {
                    name: 'mongodb',
                    databaseUser: 'app',
                    databasePassword: rndPass(),
                    environmentId: envId,
                },
            }) as Promise<DokployDatabaseRecord<'mongoId'>>,
        deploy: (id: string) => dp.mongo.Deploy({ body: { mongoId: id } }),
        one: (id: string) =>
            dp.mongo.One({
                query: { mongoId: id },
            }) as Promise<DokployDatabaseRecord<'mongoId'>>,
        buildEnvLines: (db: DokployDatabase) => {
            const appName = requireField('MongoDB', db, ['appName']);
            const user = requireField('MongoDB', db, ['databaseUser']);
            const password = requireField('MongoDB', db, ['databasePassword']);
            return [
                `MONGO_APP_NAME=${appName}`,
                `MONGO_USER=${user}`,
                `MONGO_PASSWORD=${password}`,
                `MONGO_URL=mongodb://${user}:${password}@${appName}:27017`,
            ];
        },
    },
};

async function ensureDatabase(
    type: keyof typeof DB_TYPES,
    { projectId, envId }: { projectId: string; envId: string },
): Promise<string[]> {
    const cfg = DB_TYPES[type];
    echo(`Verifying ${cfg.label} instance...`);

    const allItems = (await cfg.search(projectId)).items ?? [];
    const items = allItems.filter((item) => item.environmentId === envId);

    if (items.length > 1) {
        echo(
            chalk.red(
                `Found multiple (${items.length}) ${cfg.label} instances. Ensure there is only one.`,
            ),
        );
        process.exit(1);
    }

    const getId = (record: Record<string, unknown>): string => {
        const value = record[cfg.idField];
        if (typeof value !== 'string' || !value) {
            echo(
                chalk.red(`${cfg.label} response is missing "${cfg.idField}".`),
            );
            process.exit(1);
        }
        return value;
    };

    let db: DokployDatabase & Record<string, unknown>;
    if (items.length === 1 && items[0]) {
        const id = getId(items[0]);
        echo(chalk.green(`  ${cfg.label} -> existing instance ${id}`));
        db = items[0];
    } else {
        const created = await cfg.create(envId);
        const id = getId(created);
        echo(chalk.green(`  ${cfg.label} -> created instance ${id}`));

        await cfg.deploy(id);

        db = { [cfg.idField]: id, applicationStatus: 'idle' };
    }

    const dbId = getId(db);
    if (db.applicationStatus !== 'running') {
        echo(`  Waiting for ${cfg.label} to be running...`);
        db = await waitUntilRunning<DokployDatabase & Record<string, unknown>>(
            (id) => cfg.one(id),
            dbId,
            cfg.label,
        );
        echo(chalk.green(`  ${cfg.label} is running!`));
    } else {
        db = await cfg.one(dbId);
    }

    return cfg.buildEnvLines(db);
}

export async function ensureDb({
    projectId,
    dbs,
    staging = false,
}: {
    projectId: string;
    dbs: Partial<Record<keyof typeof DB_TYPES, boolean>>;
    staging?: boolean;
}) {
    const project = (await dp.project.One({
        query: { projectId },
    })) as DokployProject;
    const envId = requireEnvironmentId(
        project,
        staging ? 'staging' : 'production',
    );

    const lines: string[] = [];
    for (const type of ['postgres', 'redis', 'mongodb'] as const) {
        if (dbs[type]) {
            lines.push(...(await ensureDatabase(type, { projectId, envId })));
        }
    }

    appendGeneratedVars(lines);
}
