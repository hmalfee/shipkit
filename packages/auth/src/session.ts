import type {
    AccountBase,
    Deps,
    Session,
    SessionData,
    UserBase,
} from './types';

import {
    createCookieSpec,
    expireCookie,
    getSignedCookie,
    setSignedCookie,
} from './cookies';
import { generateRandomString } from './crypto';
import { AuthError } from './errors';

function getSessionCookieSpec(config: Deps['config']) {
    return createCookieSpec('session_token', {
        prefix: config.cookiePrefix,
        useSecureCookies: config.useSecureCookies,
        domain: config.cookieDomain,
        maxAge: config.session.expiresInSeconds,
    });
}

export async function issueSession<TUser extends UserBase>(
    deps: Pick<Deps<TUser>, 'redis' | 'resHeaders' | 'config'>,
    user: TUser,
): Promise<SessionData<TUser>> {
    const now = new Date();
    const session: Session = {
        token: generateRandomString(32),
        userId: user.id,
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(
            now.getTime() + deps.config.session.expiresInSeconds * 1000,
        ),
    };
    const data: SessionData<TUser> = { session, user };

    await deps.redis.createSession(data);
    await setSignedCookie(
        deps.resHeaders,
        getSessionCookieSpec(deps.config),
        session.token,
        deps.config.secret,
    );
    return data;
}

/** Reads and sliding-refreshes the Redis `{ session, user }` entry (0 Postgres queries). */
async function getSession<TUser extends UserBase>(
    deps: Pick<Deps<TUser>, 'redis' | 'reqHeaders' | 'resHeaders' | 'config'>,
): Promise<SessionData<TUser> | null> {
    const cookieSpec = getSessionCookieSpec(deps.config);
    const token = await getSignedCookie(
        deps.reqHeaders,
        cookieSpec,
        deps.config.secret,
    );
    if (!token) return null;

    const data = await deps.redis.findSession(token);
    if (!data) {
        expireCookie(deps.resHeaders, cookieSpec);
        return null;
    }

    const { expiresInSeconds, updateAgeSeconds } = deps.config.session;
    const now = Date.now();
    // Sliding-refresh: extend once `updateAgeSeconds` has elapsed since issue/last refresh.
    const dueAt =
        data.session.expiresAt.getTime() -
        expiresInSeconds * 1000 +
        updateAgeSeconds * 1000;

    if (dueAt <= now) {
        const refreshed: SessionData<TUser> = {
            session: {
                ...data.session,
                updatedAt: new Date(now),
                expiresAt: new Date(now + expiresInSeconds * 1000),
            },
            user: data.user,
        };
        await deps.redis.refreshSession(refreshed);
        await setSignedCookie(
            deps.resHeaders,
            cookieSpec,
            refreshed.session.token,
            deps.config.secret,
        );
        return refreshed;
    }

    return data;
}

export async function requireSession<TUser extends UserBase>(
    deps: Pick<Deps<TUser>, 'redis' | 'reqHeaders' | 'resHeaders' | 'config'>,
): Promise<SessionData<TUser>> {
    const data = await getSession(deps);
    if (!data) {
        throw new AuthError('UNAUTHORIZED', 'Unauthorized');
    }
    return data;
}

async function signOut<TUser extends UserBase>(
    deps: Pick<Deps<TUser>, 'redis' | 'reqHeaders' | 'resHeaders' | 'config'>,
): Promise<void> {
    const cookieSpec = getSessionCookieSpec(deps.config);
    const token = await getSignedCookie(
        deps.reqHeaders,
        cookieSpec,
        deps.config.secret,
    );
    if (token) {
        await deps.redis.deleteSession(token);
    }
    expireCookie(deps.resHeaders, cookieSpec);
}

export function createSession<
    TUser extends UserBase,
    TAccount extends AccountBase,
>(deps: Deps<TUser, TAccount>) {
    return {
        getSession: () => getSession(deps),
        signOut: () => signOut(deps),
    };
}
