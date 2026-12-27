import { implement } from '@orpc/server';

import type { RouterContract } from '@orpc/contract';
import type { Context } from '@orpc/server';
import type { AnyPublicContract, UnwrapContract } from '../contract/router';

type AsRawContract<T> =
    UnwrapContract<T> extends infer R extends RouterContract ? R : never;

/**
 * Binds a contract to a server context type.
 *
 * @example
 * const implementer = createImplementer<AppContext>()(contract);
 */
export function createImplementer<TContext extends Context>() {
    return <T extends AnyPublicContract | RouterContract>(contract: T) =>
        implement(contract as unknown as AsRawContract<T>).$context<TContext>();
}
