import path from 'node:path';

import z from 'zod';
import { chalk, echo, fs } from 'zx';

import { formatError } from '../../lib/errors.ts';
import schema from './schema.json' with { type: 'json' };

export function parseEnv(
    envString: string | undefined,
): Record<string, string> {
    const env: Record<string, string> = {};
    for (const line of (envString ?? '').split('\n')) {
        const match = /^([^=]+)=(.*)$/.exec(line);
        if (match?.[1] !== undefined && match[2] !== undefined) {
            env[match[1].trim()] = match[2].trim();
        }
    }
    return env;
}

export function stringifyEnv(envObj: Record<string, unknown>): string {
    const lines = Object.entries(envObj).map(([k, v]) => `${k}=${String(v)}`);
    return lines.length > 0 ? lines.join('\n') + '\n' : '';
}

export function requireEnvironmentId(
    project: {
        environments?: Array<{ name?: string; environmentId?: string }>;
    },
    envName = 'production',
): string {
    const envId = project.environments?.find(
        (e) => e.name === envName,
    )?.environmentId;
    if (!envId) {
        echo(chalk.red(`Could not resolve "${envName}" environmentId`));
        process.exit(1);
    }
    return envId;
}

export function appendGeneratedVars(lines: string[]) {
    if (!process.env.DOKPLOY_GENERATED) {
        echo(
            chalk.yellow(
                'Warning: DOKPLOY_GENERATED is not set, variables will not be saved.',
            ),
        );
        return;
    }
    fs.appendFileSync(process.env.DOKPLOY_GENERATED, lines.join('\n') + '\n');
}

const DokploySchema = z.fromJSONSchema(
    schema as Parameters<typeof z.fromJSONSchema>[0],
);

type AppConfig = {
    domain: {
        production: { host: string };
        staging: { host: string };
    };
};

export async function resolveAppConfig({
    repoRoot,
    appDir,
    appName,
    projectName,
    baseDomain,
}: {
    repoRoot: string;
    appDir: string;
    appName: string;
    projectName: string;
    baseDomain: string;
}): Promise<AppConfig> {
    const cfgPath = path.join(repoRoot, appDir, 'dokploy.json');
    try {
        let rawJson = await fs.readFile(cfgPath, 'utf8');
        rawJson = rawJson
            .replace(/\$\{APP_NAME\}/g, appName)
            .replace(/\$\{PROJECT_NAME\}/g, projectName)
            .replace(/\$\{BASE_DOMAIN\}/g, baseDomain);

        return DokploySchema.parse(JSON.parse(rawJson)) as AppConfig;
    } catch (err) {
        echo(chalk.red(`  Invalid or missing ${cfgPath}: ${formatError(err)}`));
        process.exit(1);
    }
}
