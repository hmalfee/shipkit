import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { logger } from '@shipkit/telemetry/logger';

import type { Table } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

export type Database<
    TSchema extends Record<string, unknown> = Record<string, never>,
> = NodePgDatabase<TSchema> & { $client: Pool };

export function createDb<
    TSchema extends Record<string, unknown> = Record<string, never>,
>(
    connectionString: string,
    options: { schema?: TSchema; debug?: boolean } = {},
): Database<TSchema> {
    const { schema, debug = false } = options;

    const pool = new Pool({ connectionString });

    if (debug) {
        pool.on('connect', () => {
            logger.info('[POSTGRES] New connection established');
        });

        pool.on('remove', () => {
            logger.info('[POSTGRES] Connection removed from the pool');
        });
    }

    pool.on('error', (err) => {
        logger.error('[POSTGRES]', { error: err });
    });

    return drizzle(pool, { schema });
}

type ColumnsOf<T extends Table> = T['_']['columns'];

/** Only the columns whose mask value is `true`. */
type Picked<T extends Table, M> = {
    [
        K in keyof M & keyof ColumnsOf<T> as M[K] extends true ? K : never
    ]: ColumnsOf<T>[K];
};

/**
 * Exhaustive column allowlist: every column must be listed as `true`
 * (exposed) or `false` (hidden). Adding a column to the table makes
 * every call site fail typecheck until a decision is made.
 */
export function pickColumns<
    T extends Table,
    const M extends Record<keyof ColumnsOf<T>, boolean>,
>(table: T, mask: M): Picked<T, M> {
    const all = getTableColumns(table) as Record<string, unknown>;
    return Object.fromEntries(
        Object.entries(mask)
            .filter(([, expose]) => expose)
            .map(([key]) => [key, all[key]]),
    ) as Picked<T, M>;
}

export * from 'drizzle-orm';
