import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';

import { ALLOWED_HTTP_METHODS } from '@shipkit/shared/constants';
import { logger } from '@shipkit/telemetry/logger';
import { traceHonoRequest } from '@shipkit/telemetry/node/hono';

import { rpc } from './api/handler';
import { env } from './env';

const app = new Hono();

// safety net: all RPC errors are handled by @shipkit/rpc internally
app.onError((err, c) => {
    logger.error('Unhandled error escaped all middlewares', { error: err });
    return c.json(
        {
            status: 500,
            message: 'An unexpected error occurred.',
        },
        500,
    );
});

app.use(traceHonoRequest({ logRequests: env.NODE_ENV !== 'production' }));
app.use(
    '/*',
    cors({
        origin: [env.WEB_URL],
        allowMethods: ALLOWED_HTTP_METHODS as unknown as string[],
        allowHeaders: ['Content-Type', 'Authorization'],
        credentials: true,
        maxAge: 86400, // Cache preflight requests for 24 hours
    }),
);
// Make sure this is the last middleware, as it will handle all requests that reach this point
app.use('/*', rpc());

serve(
    {
        fetch: app.fetch,
        port: env.PORT,
    },
    (info) => {
        logger.ops.info(`Server is running on http://localhost:${info.port}`);
    },
);
