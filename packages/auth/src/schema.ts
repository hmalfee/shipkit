import { relations } from 'drizzle-orm';
import {
    boolean,
    index,
    pgSchema,
    text,
    timestamp,
    uniqueIndex,
    uuid,
} from 'drizzle-orm/pg-core';

import type { PgColumnBuilderBase, PgSchema } from 'drizzle-orm/pg-core';

type ExtraColumns = Record<string, PgColumnBuilderBase>;

export function createAuthTables<
    TSchemaName extends string = 'auth',
    TExtraUsers extends ExtraColumns = Record<never, never>,
    TExtraAccounts extends ExtraColumns = Record<never, never>,
>(opts?: {
    /** Custom Postgres schema (e.g. `pgSchema('auth')`). Defaults to `auth`. */
    schema?: PgSchema<TSchemaName>;
    extraColumns?: {
        users?: TExtraUsers;
        accounts?: TExtraAccounts;
    };
}) {
    const schema = (opts?.schema ?? pgSchema('auth')) as PgSchema<TSchemaName>;
    const extraUsers = (opts?.extraColumns?.users ?? {}) as TExtraUsers;
    const extraAccounts = (opts?.extraColumns?.accounts ??
        {}) as TExtraAccounts;

    const users = schema.table('users', {
        id: uuid('id').defaultRandom().primaryKey(),
        name: text('name').notNull(),
        email: text('email').notNull().unique(),
        displayEmail: text('display_email').notNull(),
        emailVerified: boolean('email_verified').default(false).notNull(),
        image: text('image'),
        createdAt: timestamp('created_at').defaultNow().notNull(),
        updatedAt: timestamp('updated_at')
            .defaultNow()
            .$onUpdate(() => /* @__PURE__ */ new Date())
            .notNull(),
        ...extraUsers,
    });

    const accounts = schema.table(
        'accounts',
        {
            id: uuid('id').defaultRandom().primaryKey(),
            accountId: text('account_id').notNull(),
            providerId: text('provider_id').notNull(),
            userId: uuid('user_id')
                .notNull()
                .references(() => users.id, { onDelete: 'cascade' }),
            createdAt: timestamp('created_at').defaultNow().notNull(),
            updatedAt: timestamp('updated_at')
                .$onUpdate(() => /* @__PURE__ */ new Date())
                .notNull(),
            ...extraAccounts,
        },
        (table) => [
            index('accounts_userId_idx').on(table.userId),
            uniqueIndex('accounts_provider_account_uidx').on(
                table.providerId,
                table.accountId,
            ),
        ],
    );

    const usersRelations = relations(users, ({ many }) => ({
        accounts: many(accounts),
    }));

    const accountsRelations = relations(accounts, ({ one }) => ({
        users: one(users, {
            fields: [accounts.userId],
            references: [users.id],
        }),
    }));

    return { users, accounts, usersRelations, accountsRelations };
}
