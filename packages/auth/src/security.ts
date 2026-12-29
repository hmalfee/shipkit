import { AuthError } from './errors';

function toOrigin(url: string): string | null {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        return parsed.origin;
    } catch {
        return null;
    }
}

function hasControlChar(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
}

function isTrustedOrigin(
    url: string,
    trustedOrigins: readonly string[],
    opts: { allowRelativePaths: boolean },
): boolean {
    if (!url || hasControlChar(url)) return false;

    if (opts.allowRelativePaths && url.startsWith('/')) {
        // Block protocol-relative (`//evil.com`) and backslash (`/\evil.com`) open redirects.
        if (url.startsWith('//') || url.startsWith('/\\')) return false;
        return true;
    }

    const origin = toOrigin(url);
    if (!origin) return false;
    return trustedOrigins.some((trusted) => toOrigin(trusted) === origin);
}

export function assertSafeRedirectURL(
    url: string | undefined,
    trustedOrigins: readonly string[],
): string | undefined {
    if (!url) return undefined;
    if (!isTrustedOrigin(url, trustedOrigins, { allowRelativePaths: true })) {
        throw new AuthError('INVALID_CALLBACK_URL', 'Invalid callback URL.');
    }
    return url;
}

function assertValidOrigin(
    headers: Headers,
    trustedOrigins: readonly string[],
): void {
    const origin = headers.get('origin');
    const referer = headers.get('referer');
    const candidate =
        origin && origin.length > 0
            ? origin
            : referer
              ? (toOrigin(referer) ?? '')
              : '';

    if (!candidate || candidate === 'null') {
        throw new AuthError(
            'MISSING_OR_NULL_ORIGIN',
            'Missing or null origin.',
        );
    }

    if (
        !isTrustedOrigin(candidate, trustedOrigins, {
            allowRelativePaths: false,
        })
    ) {
        throw new AuthError('INVALID_ORIGIN', 'Invalid request origin.');
    }
}

/**
 * Validates form-style CSRF protections:
 * - Cookie present -> validate Origin/Referer
 * - No cookie, Fetch Metadata present -> block cross-site navigate, else validate Origin/Referer
 * - No cookie, no Fetch Metadata, Origin/Referer present -> validate Origin/Referer
 * - No cookie, no Fetch Metadata, no Origin/Referer -> allow (non-browser clients)
 */
export function assertFormCsrf(
    headers: Headers,
    trustedOrigins: readonly string[],
): void {
    if (headers.has('cookie')) {
        assertValidOrigin(headers, trustedOrigins);
        return;
    }

    const site = headers.get('sec-fetch-site')?.trim();
    const mode = headers.get('sec-fetch-mode')?.trim();
    const dest = headers.get('sec-fetch-dest')?.trim();

    if (site || mode || dest) {
        if (site === 'cross-site' && mode === 'navigate') {
            throw new AuthError(
                'CROSS_SITE_NAVIGATION_BLOCKED',
                'Cross-site navigation login attempt blocked.',
            );
        }
        assertValidOrigin(headers, trustedOrigins);
        return;
    }

    if (headers.get('origin') || headers.get('referer')) {
        assertValidOrigin(headers, trustedOrigins);
    }
}
