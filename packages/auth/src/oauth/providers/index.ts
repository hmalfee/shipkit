import type { OAuthTokens } from '../client';

import { AuthError } from '../../errors';
import { createGoogleProvider } from './google';

const providerFactories = {
    google: createGoogleProvider,
    // github: createGitHubProvider,  <-- only line to add/remove
} as const;

export type OAuthProviderId = keyof typeof providerFactories;

/** Each provider factory's own options, minus the framework-managed `redirectURI`. */
type OAuthProviderConfigMap = {
    [K in OAuthProviderId]: Omit<
        Parameters<(typeof providerFactories)[K]>[0],
        'redirectURI'
    >;
};

export type OAuthConfig = {
    redirectURITemplate: `${string}{${string}}${string}`;
    callbackURL: string;
    errorURL?: string;
} & OAuthProviderConfigMap;

export type OAuthUserInfo = {
    providerAccountId: string;
    email: string;
    emailVerified: boolean;
    name: string;
    image: string | null;
};

export type OAuthProvider = {
    id: OAuthProviderId;
    createAuthorizationURL(input: {
        state: string;
        codeVerifier: string;
    }): Promise<URL>;
    exchangeCode(input: {
        code: string;
        codeVerifier: string;
    }): Promise<OAuthTokens>;
    getUserInfo(tokens: OAuthTokens): OAuthUserInfo | null;
};

export function resolveOAuthProviders(
    oauth: OAuthConfig,
): Record<OAuthProviderId, OAuthProvider> {
    const { redirectURITemplate } = oauth;
    if (!redirectURITemplate || !/\{[^}]+\}/.test(redirectURITemplate)) {
        throw new AuthError(
            'OAUTH_CONFIG_ERROR',
            'OAuth redirectURITemplate must contain a placeholder (e.g., {provider})',
        );
    }

    return Object.fromEntries(
        (Object.keys(providerFactories) as OAuthProviderId[]).map((id) => {
            const factory = providerFactories[id] as (
                opts: Record<string, unknown>,
            ) => OAuthProvider;
            return [
                id,
                factory({
                    ...oauth[id],
                    redirectURI: redirectURITemplate.replace(/\{[^}]+\}/, id),
                }),
            ];
        }),
    ) as Record<OAuthProviderId, OAuthProvider>;
}
