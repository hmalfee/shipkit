import { os } from '@orpc/server';

import type { Context } from '@orpc/server';
import type { Logger } from '@shipkit/telemetry/logger';

export function routeLogging<TContext extends Context = Context>({
    logSuccess,
    logger: loggerOption,
}: {
    logSuccess: boolean;
    logger: Logger | ((context: TContext) => Logger);
}) {
    return os
        .$context<TContext>()
        .middleware(async ({ context, next, path }) => {
            if (!logSuccess) return next();
            const logger =
                typeof loggerOption === 'function'
                    ? loggerOption(context)
                    : loggerOption;
            const start = Date.now();
            const rpcPath = path.join('.');
            const result = await next();
            logger.info('[RPC] {rpcPath} executed in {durationMs}ms', {
                rpcPath,
                durationMs: Date.now() - start,
            });
            return result;
        });
}

export function simulateLatency({
    enabled,
    minMs = 300,
    maxMs = 1200,
}: {
    enabled: boolean;
    minMs?: number;
    maxMs?: number;
}) {
    return os.middleware(async ({ next }) => {
        if (enabled) {
            const delay =
                Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
        return next();
    });
}
