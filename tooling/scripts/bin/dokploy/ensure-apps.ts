import { chalk, echo, YAML } from 'zx';

import type {
    DokployApplication,
    DokployDomain,
    DokployProject,
    TraefikConfig,
} from '../../lib/dokploy/responses.ts';

import { dokploy as dp } from '../../lib/dokploy/index.ts';
import { readTraefikConfigString } from '../../lib/dokploy/responses.ts';
import { formatError } from '../../lib/errors.ts';
import { getWorkspaceRoot, resolvePackagesUnder } from '../../lib/workspace.ts';
import {
    appendGeneratedVars,
    requireEnvironmentId,
    resolveAppConfig,
} from './utils.ts';

async function ensureApplication({
    envId,
    applications,
    app,
}: {
    envId: string;
    applications: Array<{ name?: string; applicationId?: string }>;
    app: string;
}): Promise<string> {
    const existing = applications.find((a) => a.name === app);
    if (existing?.applicationId) {
        echo(`  ${app} -> existing application ${existing.applicationId}`);
        return existing.applicationId;
    }

    const created = (await dp.application.Create({
        body: { name: app, appName: app, environmentId: envId },
    })) as Partial<DokployApplication>;
    if (!created.applicationId) {
        echo(
            chalk.red(
                `application.create did not return an applicationId for ${app}.`,
            ),
        );
        process.exit(1);
    }
    echo(`  ${app} -> created application ${created.applicationId}`);
    return created.applicationId;
}

const WWW_REGEX = '^https?://www\\.(.+)';
const WWW_REPLACEMENT = 'https://${1}';

// --- Domain strategy 1: explicit base domain (dokploy.json host templates) ---
async function ensureDomainsAndRedirect({
    app,
    applicationId,
    projectName,
    baseDomain,
    staging,
    repoRoot,
    appDir,
}: {
    app: string;
    applicationId: string;
    projectName: string;
    baseDomain: string;
    staging: boolean;
    repoRoot: string;
    appDir: string;
}) {
    const env = staging ? 'staging' : 'production';
    const cfg = await resolveAppConfig({
        repoRoot,
        appDir,
        appName: app,
        projectName,
        baseDomain,
    });
    const { host } = cfg.domain[env];

    // Determine if it's an apex/www pair by comparing against baseDomain directly.
    // This is exact and TLD-agnostic — no dot-counting heuristics needed.
    // We normalize to lowercase for strict comparison.
    let bare = host.toLowerCase();
    let www: string | null = null;
    const normalizedBase = baseDomain.toLowerCase();

    if (bare === normalizedBase) {
        www = `www.${bare}`;
    } else if (bare === `www.${normalizedBase}`) {
        bare = normalizedBase;
        www = host.toLowerCase();
    }

    const existingDomains = (await dp.domain.ByApplicationId({
        query: { applicationId },
    })) as DokployDomain[] | null | undefined;
    const existing = new Set((existingDomains ?? []).map((d) => d.host));

    const domainsToEnsure = www ? [bare, www] : [host];

    for (const h of domainsToEnsure) {
        if (!existing.has(h)) {
            await dp.domain.Create({
                body: {
                    host: h,
                    port: 3000,
                    https: false,
                    certificateType: 'none',
                    path: '/',
                    applicationId,
                    domainType: 'application',
                },
            });
            echo(chalk.green(`  ${app} -> created domain http://${h}`));
        } else {
            echo(`  ${app} -> domain already exists: http://${h}`);
        }
    }

    // Configure www redirect if applicable
    if (www) {
        const appDetails = (await dp.application.One({
            query: { applicationId },
        })) as DokployApplication;
        if (
            !(appDetails.redirects ?? []).some(
                (r) =>
                    r.regex === WWW_REGEX && r.replacement === WWW_REPLACEMENT,
            )
        ) {
            await dp.redirects.Create({
                body: {
                    regex: WWW_REGEX,
                    replacement: WWW_REPLACEMENT,
                    permanent: true,
                    applicationId,
                },
            });
            echo(
                chalk.green(
                    `  -> www redirect configured (www.${bare} -> ${bare})`,
                ),
            );
        }
    }

    return bare; // canonical domain
}

// --- Domain strategy 2: no base domain, let Dokploy generate a traefik.me host ---
function extractHost(res: unknown): string {
    // The SDK's OpenAPI types leave this response untyped, so accept
    // either a bare string or an object with a domain/host field.
    const obj =
        res && typeof res === 'object'
            ? (res as { domain?: unknown; host?: unknown })
            : null;
    const host = typeof res === 'string' ? res : (obj?.domain ?? obj?.host);
    return typeof host === 'string' ? host.trim().toLowerCase() : '';
}
async function ensureGeneratedDomain({
    app,
    applicationId,
    appName,
}: {
    app: string;
    applicationId: string;
    appName: string;
}) {
    const existing =
        ((await dp.domain.ByApplicationId({ query: { applicationId } })) as
            DokployDomain[] | null | undefined) ?? [];
    // generateDomain embeds a random hash, so calling it on every run would
    // create a new host on each deploy. Reuse whatever is already attached.
    if (existing.length > 0 && existing[0]) {
        const host = existing[0].host;
        echo(`  ${app} -> domain already exists: http://${host}`);
        return host;
    }
    const host = extractHost(
        await dp.domain.GenerateDomain({ body: { appName } }),
    );
    if (!host) {
        echo(chalk.red(`domain.generateDomain returned no host for ${app}`));
        process.exit(1);
    }
    await dp.domain.Create({
        body: {
            host,
            port: 3000,
            https: false,
            certificateType: 'none',
            path: '/',
            applicationId,
            domainType: 'application',
        },
    });
    echo(chalk.green(`  ${app} -> created generated domain http://${host}`));
    return host;
}

export async function ensureApps({
    projectId,
    appsDir = './apps',
    baseDomain,
    staging = false,
}: {
    projectId: string;
    appsDir?: string;
    baseDomain?: string;
    staging?: boolean;
}) {
    const repoRoot = await getWorkspaceRoot();
    const appPackages = await resolvePackagesUnder(repoRoot, appsDir);
    if (appPackages.size === 0) {
        echo(chalk.yellow('No apps found in', appsDir, '. Skipping.'));
        return;
    }
    const apps = [...appPackages.keys()].sort();
    echo('Apps to ensure:', apps);

    if (!baseDomain) {
        echo(
            chalk.yellow(
                '  No --base-domain: using Dokploy-generated domains (dokploy.json domain config is ignored).',
            ),
        );
    }

    const project = (await dp.project.One({
        query: { projectId },
    })) as DokployProject;
    const projectName = project.name;
    const envId = requireEnvironmentId(
        project,
        staging ? 'staging' : 'production',
    );
    const applications =
        project.environments?.find((e) => e.environmentId === envId)
            ?.applications ?? [];

    const lines: string[] = [];
    for (const app of apps) {
        const applicationId = await ensureApplication({
            envId,
            applications,
            app,
        });
        // appName is Dokploy's internal name (needed both for the generated
        // domain and for the internal URL), so fetch it before the domain step.
        const { appName } = (await dp.application.One({
            query: { applicationId },
        })) as DokployApplication;
        const appDir = appPackages.get(app);
        if (!appDir) {
            echo(
                chalk.red(
                    `Could not resolve workspace directory for app "${app}".`,
                ),
            );
            process.exit(1);
        }
        const host = baseDomain
            ? await ensureDomainsAndRedirect({
                  app,
                  applicationId,
                  projectName,
                  baseDomain,
                  staging: Boolean(staging),
                  repoRoot,
                  appDir,
              })
            : await ensureGeneratedDomain({ app, applicationId, appName });

        if (staging) {
            await applyTraefikStagingConfig({ appId: applicationId });
        }

        const key = app.toUpperCase().replace(/-/g, '_');
        lines.push(
            `APP_ID_${key}=${applicationId}`,
            `INTERNAL_${key}_URL=http://${appName}:3000`,
            `${key}_URL=http://${host}`,
        );
        echo(
            `  ${app} -> APP_ID=${applicationId} internal=http://${appName}:3000 public=http://${host}`,
        );
    }

    appendGeneratedVars(lines);
}

async function applyTraefikStagingConfig({ appId }: { appId: string }) {
    const app = (await dp.application.One({
        query: { applicationId: appId },
    })) as DokployApplication;
    const { name: appName } = app;

    // Load existing config; fall back to empty object if it's missing/unparsable
    const data = await dp.application.ReadTraefikConfig({
        query: { applicationId: appId },
    });
    const currentConfigStr = readTraefikConfigString(data);
    let config: TraefikConfig;
    try {
        config = (YAML.parse(currentConfigStr) as TraefikConfig | null) ?? {};
    } catch (e) {
        echo(
            chalk.yellow(
                `  Warning: could not parse existing Traefik config for ${appName}, overwriting. (${formatError(e)})`,
            ),
        );
        config = {};
    }

    config.http ??= {};
    config.http.middlewares ??= {};
    config.http.routers ??= {};

    const noindexMiddlewareName = `${appName}-staging-noindex`;
    config.http.middlewares[noindexMiddlewareName] = {
        headers: {
            customResponseHeaders: {
                'X-Robots-Tag': 'noindex, nofollow, noarchive',
            },
        },
    };

    // Attach noindex to ALL primary routers (HTTP and HTTPS), skipping bypass routers
    const routerKeys = Object.keys(config.http.routers).filter(
        (k) =>
            k.startsWith(`${app.appName}-router`) &&
            !k.endsWith('-cors-bypass'),
    );
    for (const key of routerKeys) {
        const router = config.http.routers[key];
        if (!router) continue;
        router.middlewares ??= [];
        if (!router.middlewares.includes(noindexMiddlewareName)) {
            router.middlewares.push(noindexMiddlewareName);
        }

        // CORS preflight bypass: browsers never send credentials on OPTIONS,
        // so BasicAuth would 401 them. Higher-priority rule routes them around it.
        config.http.routers[`${key}-cors-bypass`] = {
            rule: `${router.rule} && Method(\`OPTIONS\`)`,
            service: router.service,
            entryPoints: router.entryPoints,
            middlewares: [noindexMiddlewareName],
            ...(router.tls ? { tls: router.tls } : {}),
        };
    }

    await dp.application.UpdateTraefikConfig({
        body: { applicationId: appId, traefikConfig: YAML.stringify(config) },
    });
    echo(
        chalk.cyan(
            `  Traefik config updated for ${appName} (X-Robots-Tag: noindex, CORS bypass configured)`,
        ),
    );
}
