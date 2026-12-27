import { SmartCoercionHandlerPlugin } from '@orpc/json-schema';
import { getOpenAPIMeta, OpenAPIGenerator } from '@orpc/openapi';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import {
    COMMON_ERROR_STATUSES,
    onError,
    ORPCError,
    ValidationError,
} from '@orpc/server';
import { ZodToJsonSchemaConverter } from '@orpc/zod';
import z from 'zod';

import type { Context, Router } from '@orpc/server';
import type { StandardHandlerPlugin } from '@orpc/server/standard';

import { getRPCErrorStatus } from '../status';

const DEFAULT_INTERNAL_ERROR_MESSAGE = 'An unexpected error occurred.';

export type RpcErrorResponse = {
    message: string;
    data?: unknown;
};

export type RpcErrorInfo<TContext extends Context = Context> = {
    error: unknown;
    cause: unknown;
    status: number;
    code: string;
    message: string;
    /** True when the error is not an RPC error or its HTTP status is >= 500. */
    isInternal: boolean;
    path: string;
    context: TContext;
};

export type FetchHandlerOptions<TContext extends Context = Context> = {
    docs?: { title: string; version?: string };
    onRouteMatched?: (info: { path: string; method?: string }) => void;
    /** Side-effect hook for logging / error reporting. Does not change the response. */
    onError?: (info: RpcErrorInfo<TContext>) => void | Promise<void>;
    /** Optional hook to shape error responses. When omitted (or returning `void`),
     *  internal (5xx / non-RPC) errors are masked to a generic message with no `data`. */
    formatError?: (info: RpcErrorInfo<TContext>) => RpcErrorResponse | void;
};

export async function createFetchHandler<TContext extends Context>(
    router: Router<TContext>,
    {
        docs,
        onRouteMatched,
        onError: handleError,
        formatError,
    }: FetchHandlerOptions<TContext> = {},
) {
    const converters = [new ZodToJsonSchemaConverter()];
    const plugins: StandardHandlerPlugin<TContext>[] = [
        new SmartCoercionHandlerPlugin<TContext>({ converters }),
    ];

    if (docs) {
        const { OpenAPIReferenceHandlerPlugin } =
            await import('@orpc/openapi/plugins');
        const generator = new OpenAPIGenerator({ converters });
        const spec = await generator.generate(router, {
            version: '3.1.0',
            base: {
                info: {
                    title: docs.title,
                    version: docs.version ?? '1.0.0',
                },
            },
            errorResponseBodySchema: (definedErrors, status) => {
                const dataSchemas = definedErrors
                    .map((e) => e.dataJsonSchema)
                    .filter(
                        (s): s is NonNullable<typeof s> =>
                            s !== undefined &&
                            !(
                                typeof s === 'object' &&
                                s !== null &&
                                Object.keys(s).length === 0
                            ),
                    );
                const [firstData] = dataSchemas;
                const dataSchema =
                    dataSchemas.length === 1
                        ? firstData
                        : dataSchemas.length > 1
                          ? { oneOf: dataSchemas }
                          : undefined;
                return {
                    type: 'object',
                    required: ['status', 'message'],
                    properties: {
                        status: { type: 'integer', const: status },
                        message: { type: 'string' },
                        ...(dataSchema !== undefined
                            ? { data: dataSchema }
                            : {}),
                    },
                };
            },
        });
        plugins.push(
            new OpenAPIReferenceHandlerPlugin<TContext, 'scalar'>({
                spec,
                specPath: '/openapi.json',
            }),
        );
    }

    const handler = new OpenAPIHandler<TContext>(router, {
        plugins,
        errorResponseBodyEncoder: (error) => {
            const status = getRPCErrorStatus(error);
            const data: unknown = error.data;
            return {
                status,
                message: error.message,
                ...(data !== undefined ? { data } : {}),
            };
        },
        clientInterceptors: [
            (opts) => {
                if (onRouteMatched) {
                    const meta = getOpenAPIMeta(opts.procedure);
                    if (meta?.path) {
                        onRouteMatched({
                            path: meta.path,
                            method: meta.method,
                        });
                    }
                }
                return opts.next();
            },
            onError((error) => {
                if (
                    error instanceof ORPCError &&
                    error.code === 'BAD_REQUEST' &&
                    error.cause instanceof ValidationError
                ) {
                    const zodError = new z.ZodError(
                        error.cause.issues as z.core.$ZodIssue[],
                    );
                    throw new ORPCError('BAD_REQUEST', {
                        message: z.prettifyError(zodError),
                        data: z.flattenError(zodError),
                        cause: error.cause,
                    });
                }
            }),
        ],
        interceptors: [
            async (opts) => {
                try {
                    return await opts.next();
                } catch (error) {
                    const isORPC = error instanceof ORPCError;
                    const status = isORPC ? getRPCErrorStatus(error) : 500;
                    const code: string =
                        isORPC && typeof error.code === 'string'
                            ? error.code
                            : 'INTERNAL_SERVER_ERROR';
                    const isInternal = !isORPC || status >= 500;
                    const message: string =
                        isORPC && typeof error.message === 'string'
                            ? error.message
                            : DEFAULT_INTERNAL_ERROR_MESSAGE;
                    const cause: unknown = isORPC
                        ? (error.cause ?? error)
                        : error;

                    const info: RpcErrorInfo<TContext> = {
                        error,
                        cause,
                        status,
                        code,
                        message,
                        isInternal,
                        path: opts.path.join('.'),
                        context: opts.context,
                    };

                    await handleError?.(info);

                    const formatted = formatError?.(info);
                    if (formatted) {
                        throw new ORPCError(code, {
                            message: formatted.message,
                            data: formatted.data,
                            cause,
                        });
                    }

                    if (isInternal) {
                        throw new ORPCError(code, {
                            message: DEFAULT_INTERNAL_ERROR_MESSAGE,
                            cause,
                        });
                    }

                    throw error;
                }
            },
        ],
    });

    return {
        async handle(request: Request, context: TContext): Promise<Response> {
            const { matched, response } = await handler.handle(request, {
                context,
            });
            if (matched) return response;

            const status = COMMON_ERROR_STATUSES.NOT_FOUND;
            return Response.json(
                {
                    status,
                    message: `Route ${request.method} ${new URL(request.url).pathname} not found`,
                },
                { status },
            );
        },
    };
}
