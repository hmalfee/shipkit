import { getConnInfo } from '@hono/node-server/conninfo';

import { createDb } from '@shipkit/db/pg';
import * as publicSchema from '@shipkit/db/pg/schema/public';
import { createRedisClient } from '@shipkit/db/redis';
import { createFetchHandler } from '@shipkit/rpc/server';
import { logger } from '@shipkit/telemetry/logger';
import { setActiveRouteTemplate } from '@shipkit/telemetry/node';

import { env } from '@/env';

import type { MiddlewareHandler } from 'hono';

import { appRouter } from './router';

const db = createDb(env.POSTGRES_URL, {
    schema: publicSchema,
    debug: env.NODE_ENV === 'development',
});
const redis = createRedisClient(env.REDIS_URL, {
    debug: env.NODE_ENV === 'development',
});
const handler = await createFetchHandler(appRouter, {
    docs:
        env.NODE_ENV === 'development'
            ? { title: 'shipkit API', version: '1.0.0' }
            : undefined,
    onRouteMatched: ({ path }) => setActiveRouteTemplate(path),
    onError: ({ cause, isInternal, path, context }) => {
        if (isInternal) {
            context.logger.error('[RPC] {path} failed', { path, error: cause });
        }
    },
});

export const rpc = (): MiddlewareHandler => async (c) => {
    const resHeaders = new Headers();
    const response = await handler.handle(c.req.raw, {
        reqHeaders: c.req.raw.headers,
        resHeaders,
        socketIp: getConnInfo(c).remote.address,
        db,
        redis,
        logger,
    });
    const finalResponse = c.newResponse(response.body, response);
    resHeaders.forEach((value, key) => {
        finalResponse.headers.append(key, value);
    });
    return finalResponse;
};
