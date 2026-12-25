export type AuthErrorStatus =
    | 'BAD_REQUEST'
    | 'UNAUTHORIZED'
    | 'FORBIDDEN'
    | 'CONFLICT'
    | 'TOO_MANY_REQUESTS'
    | 'INTERNAL_SERVER_ERROR';

export const AUTH_ERROR_CODES = {
    // 400 BAD_REQUEST
    DISPOSABLE_EMAIL: 'BAD_REQUEST',
    SAME_AS_CURRENT_EMAIL: 'BAD_REQUEST',
    INVALID_CALLBACK_URL: 'BAD_REQUEST',

    // 401 UNAUTHORIZED
    UNAUTHORIZED: 'UNAUTHORIZED',
    INVALID_TOKEN: 'UNAUTHORIZED',

    // 403 FORBIDDEN
    INVALID_ORIGIN: 'FORBIDDEN',
    MISSING_OR_NULL_ORIGIN: 'FORBIDDEN',
    CROSS_SITE_NAVIGATION_BLOCKED: 'FORBIDDEN',
    CONFIRMATION_REQUIRED: 'FORBIDDEN',

    // 409 CONFLICT
    EMAIL_ALREADY_EXISTS: 'CONFLICT',

    // 429 TOO_MANY_REQUESTS
    TOO_MANY_ATTEMPTS: 'TOO_MANY_REQUESTS',
    RESEND_COOLDOWN: 'TOO_MANY_REQUESTS',
    SEND_LIMIT_REACHED: 'TOO_MANY_REQUESTS',
    CHANGE_EMAIL_QUOTA_EXCEEDED: 'TOO_MANY_REQUESTS',

    // 500 INTERNAL_SERVER_ERROR
    INTERNAL_ERROR: 'INTERNAL_SERVER_ERROR',
    OAUTH_CONFIG_ERROR: 'INTERNAL_SERVER_ERROR',
} as const satisfies Record<string, AuthErrorStatus>;

export type AuthErrorCode = keyof typeof AUTH_ERROR_CODES;

export class AuthError extends Error {
    readonly code: AuthErrorCode;
    readonly status: AuthErrorStatus;

    constructor(
        code: AuthErrorCode,
        message: string,
        options?: { cause?: unknown },
    ) {
        super(message, options);
        this.name = 'AuthError';
        this.code = code;
        this.status = AUTH_ERROR_CODES[code];
    }
}

export function appendRedirectError(baseURL: string, code: string): string {
    const isRelative = baseURL.startsWith('/');
    const url = isRelative
        ? new URL(baseURL, 'http://localhost')
        : new URL(baseURL);
    url.searchParams.set('error', code);
    return isRelative
        ? `${url.pathname}${url.search}${url.hash}`
        : url.toString();
}
