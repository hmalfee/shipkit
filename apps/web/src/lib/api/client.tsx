'use client';

import { createQueryAPI } from '@shipkit/rpc/react';
import { contract } from '@shipkit/shared/contract';

import { rpc } from './fetch';

/**
 * Client-side query/mutation hooks built on top of `rpc`.
 */
export const { api, APIProvider, useUtils } = createQueryAPI(rpc, contract);
