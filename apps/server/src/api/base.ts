import { AuthError, createAuth } from '@shipkit/auth';
import { accounts, users } from '@shipkit/db/pg/schema/auth';
import {
    createContextGuard,
    createDefineRouter,
    createImplementer,
} from '@shipkit/rpc/server';
import { routeLogging, simulateLatency } from '@shipkit/rpc/server/middlewares';
import { createRateLimit } from '@shipkit/rpc/server/rate-limit';
import { contract } from '@shipkit/shared/contract';

import { env } from '@/env';

import type { Database } from '@shipkit/db/pg';
import type * as publicSchema from '@shipkit/db/pg/schema/public';
import type { Redis } from '@shipkit/db/redis';
import type { ContextFromProcedures } from '@shipkit/rpc/server';
import type { Logger } from '@shipkit/telemetry/logger';

import { authConfig } from './auth.config';

type Context = {
    reqHeaders: Headers;
    resHeaders: Headers;
    /** TCP peer address. Used for proxy headers only if the peer is in TRUSTED_PROXIES. */
    socketIp?: string | undefined;
    db: Database<typeof publicSchema>;
    redis: Redis;
    logger: Logger;
};

/** The contract bound to this app's context. Used to assemble the root router. */
export const implementer = createImplementer<Context>()(contract);

/** Every procedure in the contract, with logging, latency and session applied. */
const procedures = implementer
    .use(
        routeLogging({
            logSuccess: env.NODE_ENV === 'development',
            logger: (ctx) => ctx.logger,
        }),
    )
    .use(simulateLatency({ enabled: env.NODE_ENV === 'development' }))
    // Maps AuthError to the matched route's contract error builder (preserving cause for logs).
    // Unmatched statuses re-throw untouched so they surface and log as 500s.
    .use(async ({ next, errors }) => {
        try {
            return await next();
        } catch (err) {
            if (
                err instanceof AuthError &&
                err.status !== 'INTERNAL_SERVER_ERROR' &&
                Object.hasOwn(errors, err.status)
            ) {
                const builder = Reflect.get(errors, err.status) as
                    | ((opts: { message: string; cause: unknown }) => unknown)
                    | undefined;
                if (typeof builder === 'function') {
                    throw builder({ message: err.message, cause: err });
                }
            }
            throw err;
        }
    })
    .use(async ({ context, next }) => {
        const auth = createAuth({
            headers: {
                request: context.reqHeaders,
                response: context.resHeaders,
            },
            storage: {
                database: context.db,
                tables: { users, accounts },
                redisClient: context.redis,
            },
            config: authConfig,
        });
        const session = await auth.getSession();
        return next({ context: { auth, session } });
    });

export const defineRouter = createDefineRouter(contract, procedures);

// ----- Guards/wrappers for handlers -----

/** What every handler receives once the middleware chain from procedures has run. */
type HandlerContext = ContextFromProcedures<typeof procedures>;

export const authed = createContextGuard<HandlerContext>()({
    key: 'session',
    error: 'UNAUTHORIZED',
    message: 'You must be logged in',
});

/** @public */
export const requireAdmin = createContextGuard<HandlerContext>()({
    key: 'session',
    check: ({ session }) => session.user.roles.includes('admin'),
    error: 'FORBIDDEN',
    message: 'Admin access required',
});

export const guest = createContextGuard<HandlerContext>()({
    key: 'session',
    error: 'FORBIDDEN',
    message: 'You must be logged out',
    negate: true,
});

export const rateLimited = createRateLimit<HandlerContext>()({
    header: env.CLIENT_IP_HEADER,
    trustedProxies: env.TRUSTED_PROXIES,
    resolve: (ctx) => ({
        reqHeaders: ctx.reqHeaders,
        resHeaders: ctx.resHeaders,
        redis: ctx.redis,
        logger: ctx.logger,
        socketIp: ctx.socketIp,
        userId: ctx.session?.user.id,
    }),
});
