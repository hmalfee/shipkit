import 'server-only';

import { cache } from 'react';

import { createSSRHelpers } from '@shipkit/rpc/react';
import { contract } from '@shipkit/shared/contract';
import { logger } from '@shipkit/telemetry/logger';

import { rpc } from './fetch';
import { createQueryClient } from './query-client';

const getQueryClient = cache(() => createQueryClient());

/**
 * Server-only helpers for prefetching into the query cache and
 * hydrating it on the client, built on top of `rpc`.
 */
export const ssr = createSSRHelpers(rpc, contract, getQueryClient, {
    onPrefetchError: (queryKey, error) =>
        logger.error('[SSR Prefetch Error] Query {queryKey} failed', {
            queryKey,
            error,
        }),
});
