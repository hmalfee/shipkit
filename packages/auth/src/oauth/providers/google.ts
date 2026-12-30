import type { OAuthProviderAdapter, OAuthUserInfo } from '.';
import type { OAuthTokens } from '../client';

import {
    buildAuthorizationURL,
    decodeJwtPayload,
    exchangeAuthorizationCode,
} from '../client';

type GoogleIdTokenPayload = {
    iss?: string;
    aud?: string | string[];
    exp?: number;
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
    hd?: string;
};

const VALID_ISSUERS = new Set([
    'https://accounts.google.com',
    'accounts.google.com',
]);

function isHostedDomainAllowed(
    configured: string | undefined,
    actual: unknown,
): boolean {
    if (!configured) return true;
    if (typeof actual !== 'string' || !actual) return false;
    return configured === '*' || actual === configured;
}

export function createGoogleProvider(opts: {
    clientId: string;
    clientSecret: string;
    redirectURI: string;
    hd?: string;
}): OAuthProviderAdapter {
    return {
        id: 'google',
        createAuthorizationURL({ state, codeVerifier }) {
            return buildAuthorizationURL({
                authorizationEndpoint:
                    'https://accounts.google.com/o/oauth2/v2/auth',
                clientId: opts.clientId,
                redirectURI: opts.redirectURI,
                state,
                codeVerifier,
                scopes: ['email', 'profile', 'openid'],
                additionalParams: {
                    prompt: 'select_account',
                    include_granted_scopes: 'true',
                    hd: opts.hd,
                },
            });
        },
        exchangeCode({ code, codeVerifier }) {
            return exchangeAuthorizationCode({
                tokenEndpoint: 'https://oauth2.googleapis.com/token',
                clientId: opts.clientId,
                clientSecret: opts.clientSecret,
                code,
                codeVerifier,
                redirectURI: opts.redirectURI,
            });
        },
        getUserInfo(tokens: OAuthTokens): OAuthUserInfo | null {
            if (!tokens.idToken) return null;
            const claims = decodeJwtPayload<GoogleIdTokenPayload>(
                tokens.idToken,
            );
            if (!claims?.sub || !claims.email) return null;
            if (!claims.iss || !VALID_ISSUERS.has(claims.iss)) return null;

            const audMatches = Array.isArray(claims.aud)
                ? claims.aud.includes(opts.clientId)
                : claims.aud === opts.clientId;
            if (!audMatches) return null;

            if (!claims.exp || claims.exp * 1000 <= Date.now()) return null;
            if (!isHostedDomainAllowed(opts.hd, claims.hd)) return null;

            return {
                providerAccountId: claims.sub,
                email: claims.email,
                emailVerified: claims.email_verified === true,
                name: claims.name ?? '',
                image: claims.picture ?? null,
            };
        },
    };
}
