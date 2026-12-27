import { createORPCClient, ResponseError } from '@orpc/client';
import { OpenAPILink } from '@orpc/openapi/fetch';

import type { StandardUrl } from '@orpc/client';
import type { RouterContract, RouterContractClient } from '@orpc/contract';
import type { JsonifiedClient } from '@orpc/openapi';
import type { AnyPublicContract, UnwrapContract } from '../contract/router';

import { RPCError } from '../error';
import { STATUS_TO_CODE } from '../status';

type BodyOf<R> = R extends { body: infer B }
    ? B
    : R extends { status: number }
      ? undefined
      : R;

type UnwrapClient<T> = T extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Promise<BodyOf<R>>
    : { [K in keyof T]: UnwrapClient<T[K]> };

export default function createFetchClient<
    TContract extends AnyPublicContract | RouterContract,
>(
    contract: TContract,
    options: {
        url: string;
        headers?: () =>
            Record<string, string> | Promise<Record<string, string>>;
        fetch?: typeof fetch;
    },
) {
    type RawContract =
        UnwrapContract<TContract> extends infer R extends RouterContract
            ? R
            : never;
    const link = new OpenAPILink(contract as unknown as RawContract, {
        url: options.url as StandardUrl,
        headers: options.headers,
        fetch:
            options.fetch ??
            ((url, init) =>
                fetch(url, { credentials: 'same-origin', ...init })),
        errorResponseBodyDecoder: (body, response, defaultError) => {
            if (
                body &&
                typeof body === 'object' &&
                'message' in body &&
                typeof body.message === 'string'
            ) {
                const code =
                    STATUS_TO_CODE[response.status] ?? 'INTERNAL_SERVER_ERROR';
                return new RPCError(code, {
                    status: response.status,
                    message: body.message,
                    data: 'data' in body ? body.data : undefined,
                    cause: new ResponseError({
                        response: {
                            status: response.status,
                            headers: response.headers,
                            body,
                        },
                    }),
                });
            }
            return defaultError();
        },
    });

    const client = createORPCClient(link, {
        interceptors: [
            async (opts) => {
                const result: unknown = await opts.next();
                return result !== null &&
                    typeof result === 'object' &&
                    'body' in result
                    ? result.body
                    : undefined;
            },
        ],
    });

    return client as unknown as UnwrapClient<
        JsonifiedClient<RouterContractClient<RawContract>>
    >;
}
