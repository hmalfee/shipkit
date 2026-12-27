import { defineContract } from '@shipkit/rpc/contract';

import { auth } from './auth';
import { todo } from './todo';

export const contract = defineContract({
    auth,
    todo,
});

export type Contract = typeof contract;
