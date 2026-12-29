'use client';

import { ProcedureContract } from '@orpc/contract';
import {
    hashKey,
    partialMatchKey,
    QueryClientProvider,
    useMutation,
    useQuery,
    useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';

import type { AnySchema, ErrorMap, InitialInputSchema } from '@orpc/contract';
import type {
    QueryClient,
    UseMutationOptions,
    UseMutationResult,
    UseQueryOptions,
    UseQueryResult,
} from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { ZodObject } from 'zod';
import type { UnwrapContract } from '../contract/router';
import type { MutationMeta, QueryMeta, RPCQueryClient } from './cache';
import type {
    ContractNode,
    ErrorOf,
    IsMutation,
    ProcedureType,
    QueryKeyFn,
} from './shared';

import { unwrapQueryClient } from './cache';
import {
    getProcedureInfo,
    getQueryUtils,
    toQueryKeyOpts,
    unpackQueryArgs,
} from './shared';

// ── Internal types ───────────────────────────────────────────────────

type QueryHookOpts<TData, TError> = Omit<
    UseQueryOptions<TData, TError>,
    'queryKey' | 'queryFn' | 'meta'
> & { meta?: QueryMeta };

type MutationHookOpts<TData, TError, TVars> = Omit<
    UseMutationOptions<TData, TError, TVars>,
    'mutationFn' | 'meta'
> & { meta?: MutationMeta };

type DataUpdater<TData> =
    TData | undefined | ((old: TData | undefined) => TData | undefined);

type SetDataOpts = { updatedAt?: number };

type InputSlot = 'body' | 'query' | 'params' | 'headers';

type InputSlotSchemas<U> =
    U extends ZodObject<infer Shape>
        ? {
              [
                  K in keyof Shape & InputSlot as undefined extends Shape[K]
                      ? never
                      : K
              ]: Shape[K];
          }
        : unknown;

type WithInput<TContract, A extends unknown[]> =
    UnwrapContract<TContract> extends ProcedureContract<
        infer U,
        AnySchema,
        ErrorMap
    >
        ? [U] extends [InitialInputSchema]
            ? unknown
            : {
                  schema: U & InputSlotSchemas<U>;
                  $inferInput: A[0];
              }
        : unknown;

type MutationVars<TContract, A extends unknown[]> =
    UnwrapContract<TContract> extends ProcedureContract<
        infer U,
        AnySchema,
        ErrorMap
    >
        ? [U] extends [InitialInputSchema]
            ? void
            : A[0]
        : void;

// ── EnhancedClient type ──────────────────────────────────────────────

type EnhancedClient<TClient, TContract> = TClient extends (
    ...args: infer A
) => infer R
    ? ProcedureType<TContract> extends 'query'
        ? WithInput<TContract, A> & {
              $inferOutput: Awaited<R>;
              useQuery: undefined extends A[0]
                  ? {
                        (
                            opts?: QueryHookOpts<
                                Awaited<R>,
                                ErrorOf<TContract>
                            >,
                        ): UseQueryResult<Awaited<R>, ErrorOf<TContract>>;
                        (
                            input: A[0],
                            opts?: QueryHookOpts<
                                Awaited<R>,
                                ErrorOf<TContract>
                            >,
                        ): UseQueryResult<Awaited<R>, ErrorOf<TContract>>;
                    }
                  : (
                        input: A[0],
                        opts?: QueryHookOpts<Awaited<R>, ErrorOf<TContract>>,
                    ) => UseQueryResult<Awaited<R>, ErrorOf<TContract>>;
              useSubscribe: undefined extends A[0]
                  ? {
                        (onData: (data: Awaited<R>) => void): void;
                        (input: A[0], onData: (data: Awaited<R>) => void): void;
                    }
                  : (input: A[0], onData: (data: Awaited<R>) => void) => void;
          }
        : ProcedureType<TContract> extends 'mutation'
          ? WithInput<TContract, A> & {
                $inferOutput: Awaited<R>;
                useMutation: (
                    opts?: MutationHookOpts<
                        Awaited<R>,
                        ErrorOf<TContract>,
                        MutationVars<TContract, A>
                    >,
                ) => UseMutationResult<
                    Awaited<R>,
                    ErrorOf<TContract>,
                    MutationVars<TContract, A>
                >;
            }
          : unknown
    : {
          [K in keyof TClient & keyof TContract]: EnhancedClient<
              TClient[K],
              TContract[K]
          >;
      };

type UtilsNode<TClient, TContract> = TClient extends (
    ...args: infer A
) => infer R
    ? ProcedureType<TContract> extends 'query'
        ? {
              invalidateQuery: undefined extends A[0]
                  ? {
                        (): Promise<void>;
                        (input: A[0]): Promise<void>;
                    }
                  : (input: A[0]) => Promise<void>;
              setData: undefined extends A[0]
                  ? (
                        updater: DataUpdater<Awaited<R>>,
                        opts?: SetDataOpts,
                    ) => void
                  : (
                        input: A[0],
                        updater: DataUpdater<Awaited<R>>,
                        opts?: SetDataOpts,
                    ) => void;
          }
        : never
    : {
          invalidateQuery: () => Promise<void>;
      } & {
          [
              K in keyof TClient & keyof TContract as IsMutation<
                  TContract[K]
              > extends true
                  ? never
                  : K
          ]: UtilsNode<TClient[K], TContract[K]>;
      };

type QueryPath<TClient, TContract, TPrefix extends string = ''> = {
    [K in keyof TClient & keyof TContract & string]: IsMutation<
        TContract[K]
    > extends true
        ? never
        : TClient[K] extends (...args: never[]) => unknown
          ? ProcedureType<TContract[K]> extends 'query'
              ? `${TPrefix}${K}`
              : never
          : [QueryPath<TClient[K], TContract[K], `${TPrefix}${K}.`>] extends [
                  never,
              ]
            ? never
            : | `${TPrefix}${K}`
              | QueryPath<TClient[K], TContract[K], `${TPrefix}${K}.`>;
}[keyof TClient & keyof TContract & string];

type UtilsRoot<TClient, TContract> = UtilsNode<TClient, TContract> & {
    cancelQueries: () => Promise<void>;
    resetQueries: () => Promise<void>;
    removeQueries: (opts?: {
        except?: readonly QueryPath<TClient, TContract>[];
    }) => void;
    clearMutations: () => void;
};

// ── Subscription hook ────────────────────────────────────────────────

/**
 * Passively subscribes to a query's cached data without creating a cache entry,
 * fetching, or re-rendering the caller. Safe to mount above `HydrationBoundary`.
 */
function useQuerySubscription(
    queryKey: readonly unknown[],
    onData: (data: unknown) => void,
) {
    const queryClient = useQueryClient();
    const queryHash = hashKey(queryKey);
    const onDataRef = useRef(onData);

    useEffect(() => {
        onDataRef.current = onData;
    });

    useEffect(() => {
        const cached = queryClient.getQueryCache().get(queryHash);
        if (cached?.state.status === 'success') {
            onDataRef.current(cached.state.data);
        }

        const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
            if (event.query.queryHash !== queryHash) return;
            // HydrationBoundary emits `added` for new queries and `updated` (`setState`)
            // for existing ones; fetches and setQueryData emit `updated` (`success`).
            const isDataEvent =
                event.type === 'added'
                    ? event.query.state.status === 'success'
                    : event.type === 'updated' &&
                      (event.action.type === 'success' ||
                          (event.action.type === 'setState' &&
                              event.query.state.status === 'success'));
            if (isDataEvent) {
                onDataRef.current(event.query.state.data);
            }
        });
        return () => unsubscribe();
    }, [queryHash, queryClient]);
}

// ── Utils Proxy ──────────────────────────────────────────────────────

function resolveQueryKey(
    queryUtilsNode: Record<string, unknown>,
    path: string,
): readonly unknown[] | undefined {
    let node: unknown = queryUtilsNode;
    for (const segment of path.split('.')) {
        if (!node || typeof node !== 'object') return undefined;
        node = (node as Record<string, unknown>)[segment];
    }
    const keyFn =
        node && typeof node === 'object'
            ? (node as Record<string, unknown>).key
            : undefined;
    return typeof keyFn === 'function' ? (keyFn as QueryKeyFn)() : undefined;
}

function buildUtilsProxy(
    contractNode: ContractNode,
    queryUtilsNode: Record<string, unknown>,
    queryClient: QueryClient,
    isRoot: boolean,
): unknown {
    const cache = new Map<string, unknown>();

    return new Proxy(
        {},
        {
            get(_target, prop: string | symbol) {
                if (typeof prop !== 'string') return undefined;
                if (cache.has(prop)) return cache.get(prop);

                if (isRoot) {
                    if (prop === 'cancelQueries') {
                        const fn = () => queryClient.cancelQueries();
                        cache.set(prop, fn);
                        return fn;
                    }
                    if (prop === 'resetQueries') {
                        const fn = () => queryClient.resetQueries();
                        cache.set(prop, fn);
                        return fn;
                    }
                    if (prop === 'removeQueries') {
                        const fn = (opts?: { except?: readonly string[] }) => {
                            const except = opts?.except;
                            if (!except || except.length === 0) {
                                queryClient.removeQueries();
                                return;
                            }
                            const excludedKeys = except
                                .map((path) =>
                                    resolveQueryKey(queryUtilsNode, path),
                                )
                                .filter(
                                    (k): k is readonly unknown[] =>
                                        k !== undefined,
                                );
                            queryClient.removeQueries({
                                predicate: (q) =>
                                    !excludedKeys.some((key) =>
                                        partialMatchKey(q.queryKey, key),
                                    ),
                            });
                        };
                        cache.set(prop, fn);
                        return fn;
                    }
                    if (prop === 'clearMutations') {
                        const fn = () => queryClient.getMutationCache().clear();
                        cache.set(prop, fn);
                        return fn;
                    }
                }

                if (prop === 'invalidateQuery') {
                    const fn = async () => {
                        const keyFn = queryUtilsNode.key as
                            (() => unknown[]) | undefined;
                        if (keyFn) {
                            await queryClient.invalidateQueries({
                                queryKey: keyFn(),
                            });
                        }
                    };
                    cache.set(prop, fn);
                    return fn;
                }

                const contractChild = contractNode[prop] as
                    ContractNode | undefined;
                const queryUtilsChild = queryUtilsNode[prop] as
                    Record<string, unknown> | undefined;

                if (!contractChild || !queryUtilsChild) return undefined;

                if (contractChild instanceof ProcedureContract) {
                    const { opType, hasInput } =
                        getProcedureInfo(contractChild);

                    if (opType !== 'query') {
                        const empty = {};
                        cache.set(prop, empty);
                        return empty;
                    }

                    // Use `queryKey` (not `key`) so `type: 'query'` is included for exact `setQueryData` matches.
                    const keyFn = queryUtilsChild.queryKey as QueryKeyFn;
                    const utilsLeaf = {
                        invalidateQuery: async (...args: unknown[]) => {
                            const input = hasInput ? args[0] : undefined;
                            await queryClient.invalidateQueries({
                                queryKey: keyFn(toQueryKeyOpts(input)),
                            });
                        },
                        setData: (...args: unknown[]) => {
                            const input = hasInput ? args[0] : undefined;
                            const updater = hasInput ? args[1] : args[0];
                            const opts = (hasInput ? args[2] : args[1]) as
                                SetDataOpts | undefined;
                            queryClient.setQueryData(
                                keyFn(toQueryKeyOpts(input)),
                                updater,
                                opts,
                            );
                        },
                    };

                    cache.set(prop, utilsLeaf);
                    return utilsLeaf;
                }

                if (
                    typeof contractChild === 'object' &&
                    contractChild !== null
                ) {
                    const node = buildUtilsProxy(
                        contractChild,
                        queryUtilsChild,
                        queryClient,
                        false,
                    );
                    cache.set(prop, node);
                    return node;
                }

                return undefined;
            },
        },
    );
}

// ── enhance proxy ────────────────────────────────────────────────────

function enhance(
    clientNode: Record<string, unknown>,
    contractNode: ContractNode,
    queryUtilsNode: Record<string, unknown>,
): unknown {
    const cache = new Map<string, unknown>();

    return new Proxy(clientNode, {
        get(target, prop: string) {
            if (cache.has(prop)) return cache.get(prop);

            const clientChild = target[prop];
            const contractChild = contractNode[prop] as
                ContractNode | undefined;
            const queryUtilsChild = queryUtilsNode[prop] as
                Record<string, unknown> | undefined;

            if (clientChild === undefined) return undefined;

            if (
                typeof clientChild === 'function' &&
                contractChild &&
                contractChild instanceof ProcedureContract
            ) {
                const { opType, inputSchema, hasInput } =
                    getProcedureInfo(contractChild);

                const getQueryOpts = queryUtilsChild?.queryOptions as
                    | ((o: Record<string, unknown>) => UseQueryOptions)
                    | undefined;
                const getQueryKey = queryUtilsChild?.queryKey as
                    QueryKeyFn | undefined;
                const getMutationOpts = queryUtilsChild?.mutationOptions as
                    | ((o?: Record<string, unknown>) => UseMutationOptions)
                    | undefined;

                const enhanced = {
                    ...(inputSchema ? { schema: inputSchema as unknown } : {}),
                    ...(opType === 'query'
                        ? {
                              useQuery: (...args: unknown[]) => {
                                  const { input, opts } = unpackQueryArgs(
                                      hasInput,
                                      args,
                                  );
                                  const mergedOpts =
                                      input !== undefined
                                          ? { input, ...opts }
                                          : (opts ?? {});
                                  return useQuery(getQueryOpts!(mergedOpts));
                              },
                              useSubscribe: (...args: unknown[]) => {
                                  const input = hasInput ? args[0] : undefined;
                                  const onData = (
                                      hasInput ? args[1] : args[0]
                                  ) as (data: unknown) => void;
                                  useQuerySubscription(
                                      getQueryKey!(toQueryKeyOpts(input)),
                                      onData,
                                  );
                              },
                          }
                        : {}),
                    ...(opType === 'mutation'
                        ? {
                              useMutation: (opts?: Record<string, unknown>) =>
                                  useMutation(getMutationOpts!(opts)),
                          }
                        : {}),
                };

                cache.set(prop, enhanced);
                return enhanced;
            }

            if (
                (typeof clientChild === 'object' ||
                    typeof clientChild === 'function') &&
                clientChild !== null
            ) {
                const node = enhance(
                    clientChild as Record<string, unknown>,
                    contractChild ?? {},
                    queryUtilsChild ?? {},
                );
                cache.set(prop, node);
                return node;
            }

            return clientChild;
        },
    });
}

// ── Factory ──────────────────────────────────────────────────────────

export function createQueryAPI<
    TContract extends Record<string, unknown>,
    TClient extends Record<string, unknown>,
>(client: TClient, contract: TContract) {
    type API = EnhancedClient<TClient, TContract>;
    type Utils = UtilsRoot<TClient, TContract>;

    const queryUtils = getQueryUtils(client);

    const api = enhance(
        client as unknown as Record<string, unknown>,
        contract as unknown as ContractNode,
        queryUtils,
    ) as API;

    // ── Provider ─────────────────────────────────────────────────────

    function APIProvider(props: {
        queryClient: RPCQueryClient;
        children: ReactNode;
    }) {
        return (
            <QueryClientProvider client={unwrapQueryClient(props.queryClient)}>
                {props.children}
            </QueryClientProvider>
        );
    }

    function useUtils(): Utils {
        const queryClient = useQueryClient();
        return useMemo(
            () =>
                buildUtilsProxy(
                    contract as unknown as ContractNode,
                    queryUtils,
                    queryClient,
                    true,
                ) as Utils,
            [queryClient],
        );
    }

    return { api, useUtils, APIProvider };
}
