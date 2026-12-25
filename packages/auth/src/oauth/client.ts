import { base64UrlDecode, generateCodeChallenge } from '../crypto';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Prevents additionalParams from overriding CSRF/PKCE/correlation params. */
const RESERVED_AUTH_PARAMS = new Set([
    'state',
    'client_id',
    'redirect_uri',
    'response_type',
    'code_challenge',
    'code_challenge_method',
    'nonce',
    'scope',
]);

export type OAuthTokens = {
    tokenType?: string;
    accessToken?: string;
    refreshToken?: string;
    idToken?: string;
    scopes: string[];
};

/** Rejects HTTP redirects (SSRF guard). */
async function fetchRefusingRedirects<T>(
    url: string,
    init: RequestInit,
): Promise<T> {
    const response = await fetch(url, { ...init, redirect: 'manual' });
    if (
        response.type === 'opaqueredirect' ||
        REDIRECT_STATUSES.has(response.status)
    ) {
        throw new Error(
            `OAuth endpoint "${url}" returned an HTTP redirect (refused).`,
        );
    }
    if (!response.ok) {
        const text = (await response.text().catch(() => '')).slice(0, 500);
        throw new Error(
            `OAuth request to "${url}" failed (${response.status}): ${text}`,
        );
    }
    return (await response.json()) as T;
}

export async function buildAuthorizationURL(opts: {
    authorizationEndpoint: string;
    clientId: string;
    redirectURI: string;
    state: string;
    codeVerifier: string;
    scopes: string[];
    additionalParams?: Record<string, string | undefined>;
}): Promise<URL> {
    const url = new URL(opts.authorizationEndpoint);
    const params = url.searchParams;
    params.set('response_type', 'code');
    params.set('client_id', opts.clientId);
    params.set('redirect_uri', opts.redirectURI);
    params.set('state', opts.state);
    params.set('scope', opts.scopes.join(' '));
    params.set('code_challenge_method', 'S256');
    params.set(
        'code_challenge',
        await generateCodeChallenge(opts.codeVerifier),
    );

    if (opts.additionalParams) {
        for (const [key, value] of Object.entries(opts.additionalParams)) {
            if (!value || RESERVED_AUTH_PARAMS.has(key)) continue;
            params.set(key, value);
        }
    }
    return url;
}

function parseScopeField(scope: unknown): string[] {
    if (Array.isArray(scope)) {
        return scope
            .map((s) => (typeof s === 'string' ? s.trim() : ''))
            .filter(Boolean);
    }
    if (typeof scope === 'string') {
        return scope.trim().split(/\s+/).filter(Boolean);
    }
    return [];
}

export async function exchangeAuthorizationCode(opts: {
    tokenEndpoint: string;
    clientId: string;
    clientSecret: string;
    code: string;
    codeVerifier: string;
    redirectURI: string;
}): Promise<OAuthTokens> {
    const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: opts.code,
        code_verifier: opts.codeVerifier,
        redirect_uri: opts.redirectURI,
        client_id: opts.clientId,
        client_secret: opts.clientSecret,
    });

    const data = await fetchRefusingRedirects<Record<string, unknown>>(
        opts.tokenEndpoint,
        {
            method: 'POST',
            headers: {
                'content-type': 'application/x-www-form-urlencoded',
                accept: 'application/json',
            },
            body,
        },
    );

    return {
        tokenType:
            typeof data.token_type === 'string' ? data.token_type : undefined,
        accessToken:
            typeof data.access_token === 'string'
                ? data.access_token
                : undefined,
        refreshToken:
            typeof data.refresh_token === 'string'
                ? data.refresh_token
                : undefined,
        idToken: typeof data.id_token === 'string' ? data.id_token : undefined,
        scopes: parseScopeField(data.scope),
    };
}

/**
 * Decodes a JWT payload received directly over a TLS token-endpoint exchange
 * (OIDC Core §3.1.3.7).
 */
export function decodeJwtPayload<T>(jwt: string): T | null {
    const parts = jwt.split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    try {
        const json = new TextDecoder().decode(base64UrlDecode(parts[1]));
        return JSON.parse(json) as T;
    } catch {
        return null;
    }
}
