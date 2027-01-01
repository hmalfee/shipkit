import createClient from 'openapi-fetch';
import { chalk, echo } from 'zx';

import type { DpClient } from './client.ts';

function getClient() {
    const { DOKPLOY_URL, DOKPLOY_API_KEY, DOKPLOY_COOKIE } = process.env;
    if (!DOKPLOY_URL) {
        echo(chalk.red('Missing required env var: DOKPLOY_URL'));
        process.exit(1);
    }
    if (!DOKPLOY_API_KEY && !DOKPLOY_COOKIE) {
        echo(
            chalk.red(
                'Missing required env vars: DOKPLOY_URL, DOKPLOY_API_KEY',
            ),
        );
        process.exit(1);
    }
    const headers = DOKPLOY_API_KEY
        ? { 'x-api-key': DOKPLOY_API_KEY }
        : { Cookie: DOKPLOY_COOKIE };
    return createClient({ baseUrl: `${DOKPLOY_URL}/api`, headers });
}

type DynamicClient = Record<
    'GET' | 'POST',
    (
        path: string,
        opts: Record<string, unknown>,
    ) => Promise<{ data?: unknown; error?: unknown }>
>;

function makeMethod(
    group: string,
    name: string,
): (opts?: { query?: unknown; body?: unknown }) => Promise<unknown> {
    const path = `/${group}.${name.charAt(0).toLowerCase()}${name.slice(1)}`;
    return async ({ query, body } = {}) => {
        const opts: Record<string, unknown> = {};
        if (query !== undefined) opts.params = { query };
        if (body !== undefined) opts.body = body;
        // shortcut: path is built at runtime, so openapi-fetch's literal-path
        // typing can't apply; the public types come from DpClient.
        const client = getClient() as unknown as DynamicClient;
        const res = await client[body !== undefined ? 'POST' : 'GET'](
            path,
            opts,
        );
        if (res.error)
            throw new Error(`${path} failed: ${JSON.stringify(res.error)}`);
        return res.data;
    };
}

export const dokploy = new Proxy(
    {},
    {
        get(_, group) {
            return new Proxy(
                {},
                {
                    get(_, name) {
                        return makeMethod(String(group), String(name));
                    },
                },
            );
        },
    },
) as DpClient;
