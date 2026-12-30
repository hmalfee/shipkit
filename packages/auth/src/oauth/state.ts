import type { Deps } from '../types';

import {
    createCookieSpec,
    expireCookie,
    getSignedCookie,
    setSignedCookie,
} from '../cookies';
import { constantTimeEqual, generateRandomString } from '../crypto';

const OAUTH_STATE_TTL_SECONDS = 10 * 60;
const stateKey = (state: string) => `oauth-state:${state}`;

export type OAuthStatePayload = {
    oauthState: string;
    codeVerifier: string;
    callbackURL: string;
    errorCallbackURL?: string;
    expiresAt: number;
};

export const OAUTH_STATE_ERROR_CODES = {
    StateNotFound: 'state_not_found',
    StateInvalid: 'state_invalid',
    StateMismatch: 'state_mismatch',
} as const;

type OAuthStateErrorCode =
    (typeof OAUTH_STATE_ERROR_CODES)[keyof typeof OAUTH_STATE_ERROR_CODES];

export class OAuthStateError extends Error {
    readonly code: OAuthStateErrorCode;
    readonly errorCallbackURL?: string;

    constructor(
        code: OAuthStateErrorCode,
        message: string,
        errorCallbackURL?: string,
    ) {
        super(message);
        this.name = 'OAuthStateError';
        this.code = code;
        this.errorCallbackURL = errorCallbackURL;
    }
}

function getStateCookieSpec(config: Deps['config']) {
    return createCookieSpec('oauth_state', {
        prefix: config.cookiePrefix,
        useSecureCookies: config.useSecureCookies,
        domain: config.cookieDomain,
        maxAge: OAUTH_STATE_TTL_SECONDS,
    });
}

export async function createOAuthState(
    deps: Pick<Deps, 'redis' | 'resHeaders' | 'config'>,
    input: { callbackURL: string; errorCallbackURL?: string },
): Promise<{ state: string; codeVerifier: string }> {
    const state = generateRandomString(32);
    const codeVerifier = generateRandomString(128);
    const expiresAt = Date.now() + OAUTH_STATE_TTL_SECONDS * 1000;

    const payload: OAuthStatePayload = {
        oauthState: state,
        codeVerifier,
        callbackURL: input.callbackURL,
        errorCallbackURL: input.errorCallbackURL,
        expiresAt,
    };

    await deps.redis.setVerification(
        stateKey(state),
        JSON.stringify(payload),
        new Date(expiresAt),
    );
    await setSignedCookie(
        deps.resHeaders,
        getStateCookieSpec(deps.config),
        state,
        deps.config.secret,
    );

    return { state, codeVerifier };
}

export async function consumeOAuthState(
    deps: Pick<Deps, 'redis' | 'reqHeaders' | 'resHeaders' | 'config'>,
    stateParam: string | undefined,
): Promise<OAuthStatePayload> {
    const cookieSpec = getStateCookieSpec(deps.config);
    const cookieState = await getSignedCookie(
        deps.reqHeaders,
        cookieSpec,
        deps.config.secret,
    );
    expireCookie(deps.resHeaders, cookieSpec);

    if (!stateParam) {
        throw new OAuthStateError(
            OAUTH_STATE_ERROR_CODES.StateNotFound,
            'State not found.',
        );
    }

    const row = await deps.redis.consumeVerification(stateKey(stateParam));
    if (!row) {
        throw new OAuthStateError(
            OAUTH_STATE_ERROR_CODES.StateMismatch,
            'OAuth state not found.',
        );
    }

    let payload: OAuthStatePayload;
    try {
        payload = JSON.parse(row.value) as OAuthStatePayload;
    } catch {
        throw new OAuthStateError(
            OAUTH_STATE_ERROR_CODES.StateInvalid,
            'Invalid OAuth state data.',
        );
    }

    if (
        !cookieState ||
        !constantTimeEqual(cookieState, stateParam) ||
        !constantTimeEqual(payload.oauthState, stateParam)
    ) {
        throw new OAuthStateError(
            OAUTH_STATE_ERROR_CODES.StateMismatch,
            'OAuth state cookie mismatch.',
            payload.errorCallbackURL ?? payload.callbackURL,
        );
    }

    if (payload.expiresAt <= Date.now()) {
        throw new OAuthStateError(
            OAUTH_STATE_ERROR_CODES.StateMismatch,
            'OAuth state expired.',
            payload.errorCallbackURL ?? payload.callbackURL,
        );
    }

    return payload;
}
