import type { Context, Middleware } from '@orpc/server';

import { AuthError } from './errors';

type ErrorBuilder = (opts: { message: string; cause: unknown }) => unknown;

/**
 * oRPC middleware that maps `AuthError` to the matched route's contract
 * error builder (preserving `cause` for server logs). Unmatched statuses
 * re-throw untouched so they surface and log as 500s.
 *
 * Register AFTER `routeLogging` so mapped 4xx errors are not logged as 500s.
 */
export const authErrorHandler: Middleware<
    Context,
    Record<never, never>,
    unknown,
    unknown,
    Record<never, never>,
    Record<string, unknown>
> = async ({ next, errors }) => {
    try {
        return await next();
    } catch (err) {
        if (err instanceof AuthError && Object.hasOwn(errors, err.status)) {
            const builder = Reflect.get(errors, err.status) as
                ErrorBuilder | undefined;
            if (typeof builder === 'function') {
                throw builder({ message: err.message, cause: err });
            }
        }
        throw err;
    }
};
