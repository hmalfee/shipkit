import {
    defaultShouldDehydrateQuery,
    MutationCache,
    QueryCache,
    QueryClient,
} from '@tanstack/react-query';

import type { DefaultOptions } from '@tanstack/react-query';

/**
 * Augmentation point for consumer-defined `queryMeta` and `mutationMeta`.
 * Mirrors TanStack Query's `Register` without exposing `@tanstack/react-query`.
 */
// oxlint-disable-next-line typescript-eslint/no-empty-object-type
export interface Register {}

export type QueryMeta = Register extends { queryMeta: infer T }
    ? T
    : Record<string, unknown>;

export type MutationMeta = Register extends { mutationMeta: infer T }
    ? T
    : Record<string, unknown>;

declare const QUERY_CLIENT_BRAND: unique symbol;

/**
 * Opaque query client handle returned by `createQueryClient`.
 * Deliberately hides all underlying TanStack Query methods.
 */
export type RPCQueryClient = { readonly [QUERY_CLIENT_BRAND]: true };

export interface CreateQueryClientOptions {
    queries?: Omit<NonNullable<DefaultOptions['queries']>, 'meta'>;
    mutations?: Omit<NonNullable<DefaultOptions['mutations']>, 'meta'>;
    onQueryError?: (
        error: Error,
        query: { readonly meta: QueryMeta | undefined },
    ) => void;
    onQuerySuccess?: (
        data: unknown,
        query: { readonly meta: QueryMeta | undefined },
    ) => void;
    onMutationError?: (
        error: Error,
        mutation: { readonly meta: MutationMeta | undefined },
    ) => void;
    /** Include pending queries during SSR dehydration. @default true */
    dehydratePending?: boolean;
}

export function createQueryClient(
    options: CreateQueryClientOptions = {},
): RPCQueryClient {
    const dehydratePending = options.dehydratePending ?? true;

    const client = new QueryClient({
        defaultOptions: {
            queries: options.queries,
            mutations: options.mutations,
            dehydrate: {
                shouldDehydrateQuery: (query) =>
                    defaultShouldDehydrateQuery(query) ||
                    (dehydratePending && query.state.status === 'pending'),
            },
        },
        queryCache: new QueryCache({
            onSuccess: options.onQuerySuccess
                ? (data, query) =>
                      options.onQuerySuccess!(
                          data,
                          query as { readonly meta: QueryMeta | undefined },
                      )
                : undefined,
            onError: options.onQueryError
                ? (error, query) =>
                      options.onQueryError!(
                          error,
                          query as { readonly meta: QueryMeta | undefined },
                      )
                : undefined,
        }),
        mutationCache: new MutationCache({
            onError: options.onMutationError
                ? (error, _vars, _ctx, mutation) =>
                      options.onMutationError!(
                          error,
                          mutation as {
                              readonly meta: MutationMeta | undefined;
                          },
                      )
                : undefined,
        }),
    });

    return client as unknown as RPCQueryClient;
}

/** @internal Unwrap opaque handle inside `@shipkit/rpc/react`. */
export function unwrapQueryClient(queryClient: RPCQueryClient): QueryClient {
    return queryClient as unknown as QueryClient;
}
