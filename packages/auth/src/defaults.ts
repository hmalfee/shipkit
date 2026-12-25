import type {
    AuthConfig,
    ChangeEmailConfig,
    OtpConfig,
    ResolvedAuthConfig,
    SessionConfig,
} from './types';

const DEFAULT_SESSION_CONFIG: Readonly<SessionConfig> = {
    expiresInSeconds: 7 * 24 * 60 * 60, // 7 days
    updateAgeSeconds: 24 * 60 * 60, // 24 hours
};

const DEFAULT_OTP_CONFIG: Readonly<OtpConfig> = {
    length: 6,
    resendCooldownSeconds: 30,
    expiresInMinutes: 10,
    allowedAttempts: 3,
};

const DEFAULT_CHANGE_EMAIL_CONFIG: Readonly<ChangeEmailConfig> = {
    maxVerificationSends: 3,
    windowDays: 7,
    maxPerWindow: 3,
    cooldownHours: 24,
};

function withDefaults<T extends object>(
    defaults: Readonly<T>,
    overrides?: Partial<T>,
): T {
    const result: T = { ...defaults };
    for (const key of Object.keys(overrides ?? {}) as Array<keyof T>) {
        const value = overrides?.[key];
        if (value !== undefined) result[key] = value as T[keyof T];
    }
    return result;
}

const defaultRunInBackground = (promise: Promise<unknown>) => {
    void promise.catch(() => {
        /* callers attach their own error logging */
    });
};

export function resolveDefaults(config: AuthConfig): ResolvedAuthConfig {
    return {
        ...config,
        cookiePrefix: config.cookiePrefix ?? 'auth',
        session: withDefaults(DEFAULT_SESSION_CONFIG, config.session),
        otp: withDefaults(DEFAULT_OTP_CONFIG, config.otp),
        changeEmail: withDefaults(
            DEFAULT_CHANGE_EMAIL_CONFIG,
            config.changeEmail,
        ),
        runInBackground: config.runInBackground ?? defaultRunInBackground,
    };
}
