import { ProcedureContract } from '@orpc/contract';
import { dehydrate, HydrationBoundary } from '@tanstack/react-query';

import type { QueryExecuteOptions } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { QueryMeta, RPCQueryClient } from './cache';
import type {
    ContractNode,
    ErrorOf,
    IsMutation,
    ProcedureType,
} from './shared';

import { unwrapQueryClient } from './cache';
import { getProcedureInfo, getQueryUtils, unpackQueryArgs } from './shared';

// ── Types ────────────────────────────────────────────────────────────

type QueryOpts<TQueryFnData, TError, TData = TQueryFnData> = Omit<
    QueryExecuteOptions<TQueryFnData, TError, TData, TQueryFnData>,
    'queryKey' | 'queryFn' | 'meta'
> & { meta?: QueryMeta };

type PrefetchOpts<TData, TError> = Omit<
    QueryExecuteOptions<TData, TError>,
    'queryKey' | 'queryFn' | 'select' | 'meta'
> & { meta?: QueryMeta };

type ServerClient<TClient, TContract> = TClient extends (
    ...args: infer A
) => infer R
    ? ProcedureType<TContract> extends 'query'
        ? {
              query: undefined extends A[0]
                  ? {
                        <TData = Awaited<R>>(
                            opts?: QueryOpts<
                                Awaited<R>,
                                ErrorOf<TContract>,
                                TData
                            >,
                        ): Promise<TData>;
                        <TData = Awaited<R>>(
                            input: A[0],
                            opts?: QueryOpts<
                                Awaited<R>,
                                ErrorOf<TContract>,
                                TData
                            >,
                        ): Promise<TData>;
                    }
                  : <TData = Awaited<R>>(
                        input: A[0],
                        opts?: QueryOpts<Awaited<R>, ErrorOf<TContract>, TData>,
                    ) => Promise<TData>;
              prefetch: undefined extends A[0]
                  ? {
                        (
                            opts?: PrefetchOpts<Awaited<R>, ErrorOf<TContract>>,
                        ): Promise<void>;
                        (
                            input: A[0],
                            opts?: PrefetchOpts<Awaited<R>, ErrorOf<TContract>>,
                        ): Promise<void>;
                    }
                  : (
                        input: A[0],
                        opts?: PrefetchOpts<Awaited<R>, ErrorOf<TContract>>,
                    ) => Promise<void>;
          }
        : never
    : {
          [
              K in keyof TClient & keyof TContract as IsMutation<
                  TContract[K]
              > extends true
                  ? never
                  : K
          ]: ServerClient<TClient[K], TContract[K]>;
      };

// ── Factory ──────────────────────────────────────────────────────────

export function createSSRHelpers<
    TContract extends Record<string, unknown>,
    TClient extends Record<string, unknown>,
>(
    client: TClient,
    contract: TContract,
    getQueryClient: () => RPCQueryClient,
    options?: {
        onPrefetchError?: (
            queryKey: readonly unknown[],
            error: unknown,
        ) => void;
    },
) {
    const queryUtils = getQueryUtils(client);

    function buildProxy(
        contractNode: ContractNode,
        queryUtilsNode: Record<string, unknown>,
    ): unknown {
        const proxyCache = new Map<string, unknown>();

        return new Proxy(
            {},
            {
                get(target, prop: string) {
                    if (proxyCache.has(prop)) return proxyCache.get(prop);
                    if (Reflect.has(target, prop))
                        return Reflect.get(target, prop) as unknown;

                    const contractChild = contractNode[prop] as
                        ContractNode | undefined;
                    const queryUtilsChild = queryUtilsNode[prop] as
                        Record<string, unknown> | undefined;

                    if (!contractChild) return undefined;

                    if (contractChild instanceof ProcedureContract) {
                        const { opType, hasInput } =
                            getProcedureInfo(contractChild);
                        const getQueryOpts = queryUtilsChild?.queryOptions as
                            | ((
                                  o: Record<string, unknown>,
                              ) => QueryExecuteOptions)
                            | undefined;

                        if (opType !== 'query') {
                            proxyCache.set(prop, {} as Record<string, never>);
                            return {} as Record<string, never>;
                        }

                        const resolveQueryOpts = (args: unknown[]) => {
                            if (!getQueryOpts) return undefined;
                            const { input, opts } = unpackQueryArgs(
                                hasInput,
                                args,
                            );

                            const mergedOpts =
                                input !== undefined
                                    ? { input, ...opts }
                                    : (opts ?? {});
                            return getQueryOpts(mergedOpts);
                        };

                        const leaf = {
                            query: async (...args: unknown[]) => {
                                const queryOpts = resolveQueryOpts(args);
                                if (!queryOpts) return undefined;
                                return unwrapQueryClient(
                                    getQueryClient(),
                                ).query(queryOpts);
                            },
                            prefetch: async (...args: unknown[]) => {
                                const queryOpts = resolveQueryOpts(args);
                                if (!queryOpts) return;

                                // In SSR, prefetch swallows errors to allow client fallback.
                                // Surface them here via the optional callback.
                                try {
                                    await unwrapQueryClient(
                                        getQueryClient(),
                                    ).query(queryOpts);
                                } catch (error) {
                                    if (
                                        error &&
                                        typeof error === 'object' &&
                                        'digest' in error &&
                                        error.digest === 'DYNAMIC_SERVER_USAGE'
                                    ) {
                                        throw error;
                                    }

                                    options?.onPrefetchError?.(
                                        queryOpts.queryKey,
                                        error,
                                    );
                                }
                            },
                        };
                        proxyCache.set(prop, leaf);
                        return leaf;
                    }

                    const child = buildProxy(
                        contractChild,
                        queryUtilsChild ?? {},
                    );
                    proxyCache.set(prop, child);
                    return child;
                },
            },
        );
    }

    const api = buildProxy(
        contract as unknown as ContractNode,
        queryUtils,
    ) as ServerClient<TClient, TContract>;

    function HydrateClient({ children }: { children: ReactNode }) {
        const state = dehydrate(unwrapQueryClient(getQueryClient()));
        return <HydrationBoundary state={state}>{children}</HydrationBoundary>;
    }

    return Object.assign(api, { HydrateClient }) as ServerClient<
        TClient,
        TContract
    > & {
        HydrateClient: (props: { children: ReactNode }) => ReactNode;
    };
}
