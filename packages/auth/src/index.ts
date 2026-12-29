import type { AccountsTable, UsersTable } from './store/drizzle';
import type { CreateAuthContext, Deps } from './types';

import { resolveDefaults } from './defaults';
import { createChangeEmail } from './flows/change-email';
import { createEmailSignIn } from './flows/email-sign-in';
import { createOAuth } from './flows/oauth';
import { createProfile } from './flows/profile';
import { createSession } from './session';
import { createDrizzleStore } from './store/drizzle';
import { createRedisStore, getUserDateColumns } from './store/redis';

export { AuthError, AUTH_ERROR_CODES } from './errors';
export { createAuthTables } from './schema';
export type { AuthErrorCode, AuthErrorStatus } from './errors';
export type { EmailSignInErrorCode } from './flows/email-sign-in';
export type { OAuthCallbackErrorCode } from './flows/oauth';
export type { AccountsTable, Tables, UsersTable } from './store/drizzle';
export type {
    AccountBase,
    AuthConfig,
    CreateAuthContext,
    Database,
    OAuthProviderId,
    Session,
    SessionData,
    UserBase,
} from './types';

export function createAuth<
    TUsers extends UsersTable,
    TAccounts extends AccountsTable,
>(ctx: CreateAuthContext<TUsers, TAccounts>) {
    type TUser = TUsers['$inferSelect'];
    type TAccount = TAccounts['$inferSelect'];
    const config = resolveDefaults(ctx.config);
    const userDateColumns = getUserDateColumns(ctx.storage.tables.users);
    const deps: Deps<TUser, TAccount> = {
        db: createDrizzleStore<TUsers, TAccounts>(
            ctx.storage.database,
            ctx.storage.tables,
        ),
        redis: createRedisStore<TUser>(
            ctx.storage.redisClient,
            config.cookiePrefix,
            config.session.expiresInSeconds,
            userDateColumns,
        ),
        reqHeaders: ctx.headers.request,
        resHeaders: ctx.headers.response,
        config,
    };

    return {
        ...createSession(deps),
        ...createEmailSignIn(deps),
        ...createOAuth(deps),
        ...createChangeEmail(deps),
        ...createProfile(deps),
    };
}

export type Auth<
    TUsers extends UsersTable = UsersTable,
    TAccounts extends AccountsTable = AccountsTable,
> = ReturnType<typeof createAuth<TUsers, TAccounts>>;
