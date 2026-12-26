import { and, eq } from 'drizzle-orm';

import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { AccountBase, Database, UserBase } from '../types';
import type { RedisStore } from './redis';

export type UsersTable = PgTable & {
    $inferSelect: UserBase;
    id: AnyPgColumn;
    name: AnyPgColumn;
    email: AnyPgColumn;
    displayEmail: AnyPgColumn;
    emailVerified: AnyPgColumn;
    image: AnyPgColumn;
    createdAt: AnyPgColumn;
    updatedAt: AnyPgColumn;
};

export type AccountsTable = PgTable & {
    $inferSelect: AccountBase;
    id: AnyPgColumn;
    userId: AnyPgColumn;
    providerId: AnyPgColumn;
    accountId: AnyPgColumn;
    createdAt: AnyPgColumn;
    updatedAt: AnyPgColumn;
};

export type Tables<
    TUsers extends UsersTable = UsersTable,
    TAccounts extends AccountsTable = AccountsTable,
> = {
    users: TUsers;
    accounts: TAccounts;
};

export function isPgUniqueViolation(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const record = err as { code?: unknown; cause?: { code?: unknown } };
    return record.code === '23505' || record.cause?.code === '23505';
}

const CLEANUP_LOCK_TTL_SECONDS = 5;
const CLEANUP_LOCK_WAIT_MS = 2000;
const CLEANUP_LOCK_POLL_MS = 250;

export function createDrizzleStore<
    TUsers extends UsersTable,
    TAccounts extends AccountsTable,
>(db: Database, tables: Tables<TUsers, TAccounts>) {
    type TUser = TUsers['$inferSelect'];
    type TAccount = TAccounts['$inferSelect'];
    const users = tables.users as UsersTable;
    const accounts = tables.accounts as AccountsTable;

    async function findUserById(id: string): Promise<TUser | null> {
        const [row] = await db
            .select()
            .from(users)
            .where(eq(users.id, id))
            .limit(1);
        return (row as TUser | undefined) ?? null;
    }

    async function findUserByEmail(
        normalizedEmail: string,
    ): Promise<TUser | null> {
        const [row] = await db
            .select()
            .from(users)
            .where(eq(users.email, normalizedEmail))
            .limit(1);
        return (row as TUser | undefined) ?? null;
    }

    async function createUserWithAccount(
        userData: {
            email: string;
            displayEmail: string;
            name: string;
            emailVerified: boolean;
            image?: string | null;
        },
        accountData: { providerId: string; accountId: string },
    ): Promise<{ user: TUser; account: TAccount }> {
        return db.transaction(async (tx) => {
            const [user] = await tx
                .insert(users)
                .values({
                    email: userData.email,
                    displayEmail: userData.displayEmail,
                    name: userData.name,
                    emailVerified: userData.emailVerified,
                    image: userData.image ?? null,
                })
                .returning();
            if (!user) throw new Error('Failed to create user');

            const [account] = await tx
                .insert(accounts)
                .values({
                    userId: (user as TUser).id,
                    providerId: accountData.providerId,
                    accountId: accountData.accountId,
                    updatedAt: new Date(),
                })
                .returning();
            if (!account) throw new Error('Failed to create account');

            return {
                user: user as TUser,
                account: account as TAccount,
            };
        });
    }

    async function updateUser(
        id: string,
        patch: Partial<
            Pick<
                UserBase,
                'name' | 'image' | 'email' | 'displayEmail' | 'emailVerified'
            >
        >,
    ): Promise<TUser | null> {
        const [row] = await db
            .update(users)
            .set(patch)
            .where(eq(users.id, id))
            .returning();
        return (row as TUser | undefined) ?? null;
    }

    async function findAccountByKey(
        providerId: string,
        accountId: string,
    ): Promise<TAccount | null> {
        const [row] = await db
            .select()
            .from(accounts)
            .where(
                and(
                    eq(accounts.providerId, providerId),
                    eq(accounts.accountId, accountId),
                ),
            )
            .limit(1);
        return (row as TAccount | undefined) ?? null;
    }

    async function createAccount(data: {
        userId: string;
        providerId: string;
        accountId: string;
    }): Promise<TAccount> {
        const [row] = await db
            .insert(accounts)
            .values({
                userId: data.userId,
                providerId: data.providerId,
                accountId: data.accountId,
                updatedAt: new Date(),
            })
            .returning();
        if (!row) throw new Error('Failed to create account');
        return row as TAccount;
    }

    /**
     * Strips all accounts & sessions accrued before email ownership was proven.
     */
    async function revokeUnprovenAccountAccess(
        userId: string,
        redis: RedisStore<TUser>,
    ): Promise<TUser | null> {
        const lockId = `revoke-unproven:${userId}`;
        const acquired = await redis.acquireLock(
            lockId,
            CLEANUP_LOCK_TTL_SECONDS,
        );

        if (!acquired) {
            const deadline = Date.now() + CLEANUP_LOCK_WAIT_MS;
            while (Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, CLEANUP_LOCK_POLL_MS));
                const current = await findUserById(userId);
                if (!current || current.emailVerified) return current;
            }
            return findUserById(userId);
        }

        try {
            const current = await findUserById(userId);
            if (!current || current.emailVerified) return current;

            const updated = await db.transaction(async (tx) => {
                await tx.delete(accounts).where(eq(accounts.userId, userId));
                const [row] = await tx
                    .update(users)
                    .set({ emailVerified: true })
                    .where(eq(users.id, userId))
                    .returning();
                return (row as TUser | undefined) ?? null;
            });

            await redis.deleteUserSessions(userId);
            return updated;
        } finally {
            await redis.releaseLock(lockId);
        }
    }

    return {
        findUserById,
        findUserByEmail,
        createUserWithAccount,
        updateUser,
        findAccountByKey,
        createAccount,
        revokeUnprovenAccountAccess,
    };
}

export type DrizzleStore<
    TUser extends UserBase = UserBase,
    TAccount extends AccountBase = AccountBase,
> = ReturnType<
    typeof createDrizzleStore<
        UsersTable & { $inferSelect: TUser },
        AccountsTable & { $inferSelect: TAccount }
    >
>;
