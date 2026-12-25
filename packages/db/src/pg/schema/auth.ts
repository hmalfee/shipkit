import { pgEnum, pgSchema } from 'drizzle-orm/pg-core';

import { createAuthTables } from '@shipkit/auth';
import { USER_ROLE_VALUES } from '@shipkit/shared/constants';

import type { UserRole } from '@shipkit/shared/constants';

export const authSchema = pgSchema('auth');
export const userRoleEnum = pgEnum('user_role_enum', USER_ROLE_VALUES);

export const { users, accounts, usersRelations, accountsRelations } =
    createAuthTables({
        schema: authSchema,
        extraColumns: {
            users: {
                roles: userRoleEnum('roles')
                    .array()
                    .$type<UserRole[]>()
                    .default(['user'])
                    .notNull(),
            },
        },
    });
