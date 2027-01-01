export type DokployApplication = {
    applicationId: string;
    name: string;
    appName: string;
    environmentId?: string;
    redirects?: Array<{ regex?: string; replacement?: string }>;
};

export type DokployDatabase = {
    appName?: string;
    applicationStatus?: string;
    databaseUser?: string;
    databasePassword?: string;
    password?: string;
    databaseName?: string;
    environmentId?: string;
};

export type DokployDatabaseRecord<IdField extends string> = DokployDatabase &
    Record<IdField, string>;

export type DokployDatabaseSearch<IdField extends string> = {
    items?: Array<DokployDatabaseRecord<IdField>>;
};

export type DokployEnvironment = {
    environmentId: string;
    name?: string;
    env?: string | null;
    applications?: DokployApplication[];
    postgres?: Array<{ name?: string; postgresId: string }>;
    redis?: Array<{ name?: string; redisId: string }>;
    mongos?: Array<{ name?: string; mongoId: string }>;
    compose?: Array<{ name?: string }>;
};

export type DokployProject = {
    projectId: string;
    name: string;
    environments?: DokployEnvironment[];
};

export type DokployDomain = { host: string };
export type DokployApiKey = { key: string };
export type DokployCompose = { composeId: string };
export type DokploySchedule = { name?: string };

type TraefikRouter = {
    rule?: string;
    service?: string;
    entryPoints?: string[];
    middlewares?: string[];
    tls?: unknown;
};

export type TraefikConfig = {
    http?: {
        middlewares?: Record<string, unknown>;
        routers?: Record<string, TraefikRouter>;
    };
};

export function readTraefikConfigString(res: unknown): string {
    if (typeof res === 'string') return res;
    if (
        res &&
        typeof res === 'object' &&
        'traefikConfig' in res &&
        typeof res.traefikConfig === 'string'
    ) {
        return res.traefikConfig;
    }
    return '';
}
