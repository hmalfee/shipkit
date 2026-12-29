import type { TablesRelationalConfig } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type { OAuthConfig, OAuthProviderId } from './oauth/providers';
import type {
    AccountsTable,
    DrizzleStore,
    Tables,
    UsersTable,
} from './store/drizzle';
import type { RedisStore } from './store/redis';

/** Structural Redis contract satisfied directly by ioredis. */
export type RedisClient = {
    get(key: string): Promise<string | null>;
    set(
        key: string,
        value: string,
        expiryMode: 'EX',
        time: number,
    ): Promise<unknown>;
    set(
        key: string,
        value: string,
        expiryMode: 'EX',
        time: number,
        setMode: 'NX',
    ): Promise<string | null>;
    del(...keys: string[]): Promise<number>;
    getdel(key: string): Promise<string | null>;
};

export type Database = PgDatabase<
    PgQueryResultHKT,
    Record<string, unknown>,
    TablesRelationalConfig
>;

export type { OAuthProviderId };

/**
 * Core columns `@shipkit/auth` reads/writes on `users`.
 * Any additional columns defined on the caller's Drizzle table (e.g. `roles`)
 * flow through automatically via `TUsers['$inferSelect']`.
 */
export type UserBase = {
    id: string;
    name: string;
    email: string;
    displayEmail: string;
    emailVerified: boolean;
    image: string | null;
    createdAt: Date;
    updatedAt: Date;
};

export type AccountBase = {
    id: string;
    userId: string;
    providerId: string;
    accountId: string;
    createdAt: Date;
    updatedAt: Date;
};

export type Session = {
    token: string;
    userId: string;
    createdAt: Date;
    updatedAt: Date;
    expiresAt: Date;
};

export type SessionData<TUser extends UserBase = UserBase> = {
    session: Session;
    user: TUser;
};

export type ChangeEmailStage = 'confirmation' | 'verification';

export type OtpConfig = {
    length: number;
    resendCooldownSeconds: number;
    expiresInMinutes: number;
    allowedAttempts: number;
};

type EmailSignInConfig = {
    verifyURL: string;
};

export type ChangeEmailConfig = {
    maxVerificationSends: number;
    windowDays: number;
    maxPerWindow: number;
    cooldownHours: number;
};

export type SessionConfig = {
    expiresInSeconds: number;
    updateAgeSeconds: number;
};

type OnSendSignInEmail = (payload: {
    email: string;
    otp: string;
    magicLink: { token: string; url: string };
    expiresInMinutes: number;
}) => Promise<void>;

type OnSendChangeEmail = (
    payload:
        | {
              stage: ChangeEmailStage;
              email: string;
              otp: string;
              expiresInMinutes: number;
          }
        | {
              stage: 'notification';
              email: string;
              newEmail: string;
          },
) => Promise<void>;

export type AuthConfig = {
    secret: string;
    trustedOrigins: string[];
    useSecureCookies: boolean;
    cookiePrefix?: string;
    cookieDomain?: string;
    session?: Partial<SessionConfig>;
    otp?: Partial<OtpConfig>;
    emailSignIn: EmailSignInConfig;
    changeEmail?: Partial<ChangeEmailConfig>;
    oauth: OAuthConfig;
    onSendSignInEmail: OnSendSignInEmail;
    onSendChangeEmail: OnSendChangeEmail;
    /** Optional hook for serverless waitUntil semantics. Defaults to fire-and-forget. */
    runInBackground?: (promise: Promise<unknown>) => Promise<void> | void;
};

export type ResolvedAuthConfig = Omit<
    AuthConfig,
    'cookiePrefix' | 'session' | 'otp' | 'changeEmail' | 'runInBackground'
> & {
    cookiePrefix: string;
    session: SessionConfig;
    otp: OtpConfig;
    changeEmail: ChangeEmailConfig;
    runInBackground: (promise: Promise<unknown>) => Promise<void> | void;
};

export type Deps<
    TUser extends UserBase = UserBase,
    TAccount extends AccountBase = AccountBase,
> = {
    db: DrizzleStore<TUser, TAccount>;
    redis: RedisStore<TUser>;
    reqHeaders: Headers;
    resHeaders: Headers;
    config: ResolvedAuthConfig;
};

export interface CreateAuthContext<
    TUsers extends UsersTable = UsersTable,
    TAccounts extends AccountsTable = AccountsTable,
> {
    headers: { request: Headers; response: Headers };
    storage: {
        database: Database;
        tables: Tables<TUsers, TAccounts>;
        redisClient: RedisClient;
    };
    config: AuthConfig;
}

export type RedirectResult = {
    redirectTo: string;
    success: boolean;
};
