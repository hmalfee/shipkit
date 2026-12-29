import { getTableColumns } from 'drizzle-orm';

import type { RedisClient, Session, SessionData, UserBase } from '../types';
import type { UsersTable } from './drizzle';

type ActiveSessionRef = { token: string; expiresAt: number };

type SerializedSession = Omit<
    Session,
    'createdAt' | 'updatedAt' | 'expiresAt'
> & {
    createdAt: string;
    updatedAt: string;
    expiresAt: string;
};

type SerializedSessionData = {
    session: SerializedSession;
    user: Record<string, unknown>;
};

type StoredVerification = { value: string; expiresAt: number };

function ttlSecondsFrom(expiresAtMs: number, now = Date.now()): number {
    return Math.ceil((expiresAtMs - now) / 1000);
}

const userDateColumnsCache = new WeakMap<UsersTable, readonly string[]>();

/** Finds every Drizzle column whose JS value is a `Date` so custom timestamp columns revive automatically. */
export function getUserDateColumns(table: UsersTable): readonly string[] {
    const cached = userDateColumnsCache.get(table);
    if (cached) return cached;
    const columns = Object.entries(getTableColumns(table))
        .filter(([, column]) => column.dataType === 'date')
        .map(([key]) => key);
    userDateColumnsCache.set(table, columns);
    return columns;
}

function hydrateSessionData<TUser extends UserBase>(
    raw: string | null,
    dateColumns: readonly string[],
): SessionData<TUser> | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as SerializedSessionData;
        if (!parsed?.session || !parsed?.user) return null;

        const expiresAt = new Date(parsed.session.expiresAt);
        const createdAt = new Date(parsed.session.createdAt);
        const updatedAt = new Date(parsed.session.updatedAt);
        if (
            !Number.isFinite(expiresAt.getTime()) ||
            !Number.isFinite(createdAt.getTime()) ||
            !Number.isFinite(updatedAt.getTime())
        ) {
            return null;
        }

        const user = { ...parsed.user };
        for (const key of dateColumns) {
            const value = user[key];
            if (typeof value === 'string') {
                const revived = new Date(value);
                if (!Number.isFinite(revived.getTime())) return null;
                user[key] = revived;
            }
        }

        return {
            session: { ...parsed.session, createdAt, updatedAt, expiresAt },
            user: user as TUser,
        };
    } catch {
        return null;
    }
}

export function createRedisStore<TUser extends UserBase = UserBase>(
    client: RedisClient,
    keyPrefix: string,
    sessionMaxTtlSeconds: number,
    userDateColumns: readonly string[] = ['createdAt', 'updatedAt'],
) {
    const sessionKey = (token: string) => `${keyPrefix}:session:${token}`;
    const userSessionsKey = (userId: string) =>
        `${keyPrefix}:user-sessions:${userId}`;
    const revokedBeforeKey = (userId: string) =>
        `${keyPrefix}:user-revoked-before:${userId}`;
    const verifyKey = (id: string) => `${keyPrefix}:verify:${id}`;
    const lockKey = (id: string) => `${keyPrefix}:lock:${id}`;

    async function readActiveRefs(userId: string): Promise<ActiveSessionRef[]> {
        const raw = await client.get(userSessionsKey(userId));
        if (!raw) return [];
        try {
            return JSON.parse(raw) as ActiveSessionRef[];
        } catch {
            return [];
        }
    }

    async function writeActiveRefs(
        userId: string,
        refs: ActiveSessionRef[],
    ): Promise<void> {
        const now = Date.now();
        const valid = refs
            .filter((r) => r.expiresAt > now)
            .sort((a, b) => a.expiresAt - b.expiresAt);
        if (valid.length === 0) {
            await client.del(userSessionsKey(userId));
            return;
        }
        const maxExpiry = valid.at(-1)!.expiresAt;
        const ttl = ttlSecondsFrom(maxExpiry, now);
        if (ttl > 0) {
            await client.set(
                userSessionsKey(userId),
                JSON.stringify(valid),
                'EX',
                ttl,
            );
        } else {
            await client.del(userSessionsKey(userId));
        }
    }

    async function writeSessionData(data: SessionData<TUser>): Promise<void> {
        const ttl = ttlSecondsFrom(data.session.expiresAt.getTime());
        if (ttl <= 0) {
            await client.del(sessionKey(data.session.token));
            return;
        }
        await client.set(
            sessionKey(data.session.token),
            JSON.stringify(data),
            'EX',
            ttl,
        );
    }

    return {
        async createSession(data: SessionData<TUser>): Promise<void> {
            await writeSessionData(data);
            const refs = await readActiveRefs(data.session.userId);
            refs.push({
                token: data.session.token,
                expiresAt: data.session.expiresAt.getTime(),
            });
            await writeActiveRefs(data.session.userId, refs);
        },

        async findSession(token: string): Promise<SessionData<TUser> | null> {
            const data = hydrateSessionData<TUser>(
                await client.get(sessionKey(token)),
                userDateColumns,
            );
            if (!data) return null;

            const now = Date.now();
            if (data.session.expiresAt.getTime() <= now) {
                await client.del(sessionKey(token));
                return null;
            }

            // Cutoff check: protects against index races during bulk revocation.
            const revokedRaw = await client.get(
                revokedBeforeKey(data.session.userId),
            );
            if (revokedRaw) {
                const revokedBefore = Number(revokedRaw);
                if (
                    Number.isFinite(revokedBefore) &&
                    data.session.createdAt.getTime() < revokedBefore
                ) {
                    await client.del(sessionKey(token));
                    return null;
                }
            }

            return data;
        },

        async refreshSession(data: SessionData<TUser>): Promise<void> {
            await writeSessionData(data);
            const refs = await readActiveRefs(data.session.userId);
            const next = refs.filter((r) => r.token !== data.session.token);
            next.push({
                token: data.session.token,
                expiresAt: data.session.expiresAt.getTime(),
            });
            await writeActiveRefs(data.session.userId, next);
        },

        /** Fan-out an updated user record to every active Redis session for that user. */
        async updateUserInSessions(userId: string, user: TUser): Promise<void> {
            const refs = await readActiveRefs(userId);
            if (refs.length === 0) return;

            const results = await Promise.all(
                refs.map(async (ref): Promise<ActiveSessionRef | null> => {
                    const existing = hydrateSessionData<TUser>(
                        await client.get(sessionKey(ref.token)),
                        userDateColumns,
                    );
                    if (!existing) return null;
                    const ttl = ttlSecondsFrom(
                        existing.session.expiresAt.getTime(),
                    );
                    if (ttl <= 0) {
                        await client.del(sessionKey(ref.token));
                        return null;
                    }
                    await writeSessionData({ session: existing.session, user });
                    return {
                        token: existing.session.token,
                        expiresAt: existing.session.expiresAt.getTime(),
                    };
                }),
            );

            await writeActiveRefs(
                userId,
                results.filter((ref): ref is ActiveSessionRef => ref !== null),
            );
        },

        async deleteSession(token: string, userId?: string): Promise<void> {
            let resolvedUserId = userId;
            if (!resolvedUserId) {
                const existing = hydrateSessionData<TUser>(
                    await client.get(sessionKey(token)),
                    userDateColumns,
                );
                resolvedUserId = existing?.session.userId;
            }
            await client.del(sessionKey(token));
            if (resolvedUserId) {
                const refs = await readActiveRefs(resolvedUserId);
                await writeActiveRefs(
                    resolvedUserId,
                    refs.filter((r) => r.token !== token),
                );
            }
        },

        async deleteUserSessions(userId: string): Promise<void> {
            const prevRaw = await client.get(revokedBeforeKey(userId));
            const prevCutoff = prevRaw ? Number(prevRaw) : 0;
            const cutoff = Math.max(Date.now(), prevCutoff || 0);
            await client.set(
                revokedBeforeKey(userId),
                String(cutoff),
                'EX',
                sessionMaxTtlSeconds,
            );

            const refs = await readActiveRefs(userId);
            if (refs.length > 0) {
                await client.del(...refs.map((r) => sessionKey(r.token)));
            }
            await client.del(userSessionsKey(userId));
        },

        async setVerification(
            identifier: string,
            value: string,
            expiresAt: Date,
        ): Promise<void> {
            const ttl = ttlSecondsFrom(expiresAt.getTime());
            if (ttl <= 0) {
                await client.del(verifyKey(identifier));
                return;
            }
            const payload: StoredVerification = {
                value,
                expiresAt: expiresAt.getTime(),
            };
            await client.set(
                verifyKey(identifier),
                JSON.stringify(payload),
                'EX',
                ttl,
            );
        },

        async getVerification(
            identifier: string,
        ): Promise<{ value: string; expiresAt: Date } | null> {
            const raw = await client.get(verifyKey(identifier));
            if (!raw) return null;
            try {
                const parsed = JSON.parse(raw) as StoredVerification;
                if (parsed.expiresAt <= Date.now()) {
                    await client.del(verifyKey(identifier));
                    return null;
                }
                return {
                    value: parsed.value,
                    expiresAt: new Date(parsed.expiresAt),
                };
            } catch {
                return null;
            }
        },

        /** Atomic single-use read-and-delete via Redis GETDEL. */
        async consumeVerification(
            identifier: string,
        ): Promise<{ value: string; expiresAt: Date } | null> {
            const raw = await client.getdel(verifyKey(identifier));
            if (!raw) return null;
            try {
                const parsed = JSON.parse(raw) as StoredVerification;
                if (parsed.expiresAt <= Date.now()) return null;
                return {
                    value: parsed.value,
                    expiresAt: new Date(parsed.expiresAt),
                };
            } catch {
                return null;
            }
        },

        async deleteVerification(identifier: string): Promise<void> {
            await client.del(verifyKey(identifier));
        },

        async acquireLock(
            identifier: string,
            ttlSeconds: number,
        ): Promise<boolean> {
            const res = await client.set(
                lockKey(identifier),
                '1',
                'EX',
                ttlSeconds,
                'NX',
            );
            return res === 'OK';
        },

        async releaseLock(identifier: string): Promise<void> {
            await client.del(lockKey(identifier));
        },
    };
}

export type RedisStore<TUser extends UserBase = UserBase> = ReturnType<
    typeof createRedisStore<TUser>
>;
