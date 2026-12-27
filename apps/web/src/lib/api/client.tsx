'use client';

import { createQueryAPI } from '@shipkit/rpc/react';
import { contract } from '@shipkit/shared/contract';

import { rpc } from './rpc';

/**
 * Client-side React Query layer built on top of `rpc`.
 */
export const { api, APIProvider, useUtils } = createQueryAPI(rpc, contract);
