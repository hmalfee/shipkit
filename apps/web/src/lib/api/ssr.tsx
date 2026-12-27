import 'server-only';

import { cache } from 'react';

import { createSSRHelpers } from '@shipkit/rpc/react';
import { contract } from '@shipkit/shared/contract';
import { logger } from '@shipkit/telemetry/logger';

import { createQueryClient } from './query-client';
import { rpc } from './rpc';

const getQueryClient = cache(() => createQueryClient());

/**
 * Server-only helpers for prefetching into the React Query cache and
 * hydrating it on the client, built on top of `rpc`.
 */
export const ssr = createSSRHelpers(rpc, contract, getQueryClient, {
    onPrefetchError: (queryKey, error) =>
        logger.error('[SSR Prefetch Error] Query {queryKey} failed', {
            queryKey,
            error,
        }),
});
