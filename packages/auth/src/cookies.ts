import { signValue, verifySignedValue } from './crypto';

type CookieAttributes = {
    httpOnly: boolean;
    sameSite: 'Lax' | 'Strict' | 'None';
    path: string;
    secure: boolean;
    domain?: string;
    maxAge?: number;
};

export type CookieSpec = {
    name: string;
    attributes: CookieAttributes;
};

export function createCookieSpec(
    baseName: string,
    opts: {
        prefix: string;
        useSecureCookies: boolean;
        domain?: string;
        maxAge: number;
    },
): CookieSpec {
    const plainName = `${opts.prefix}.${baseName}`;
    return {
        name: opts.useSecureCookies ? `__Secure-${plainName}` : plainName,
        attributes: {
            httpOnly: true,
            sameSite: 'Lax',
            path: '/',
            secure: opts.useSecureCookies,
            ...(opts.domain ? { domain: opts.domain } : {}),
            maxAge: opts.maxAge,
        },
    };
}

function serializeCookie(
    name: string,
    value: string,
    attrs: CookieAttributes,
): string {
    const parts = [
        `${name}=${encodeURIComponent(value)}`,
        `Path=${attrs.path}`,
    ];
    if (attrs.maxAge !== undefined) parts.push(`Max-Age=${attrs.maxAge}`);
    if (attrs.domain) parts.push(`Domain=${attrs.domain}`);
    if (attrs.sameSite) parts.push(`SameSite=${attrs.sameSite}`);
    if (attrs.secure) parts.push('Secure');
    if (attrs.httpOnly) parts.push('HttpOnly');
    return parts.join('; ');
}

function parseCookieHeader(headers: Headers): Map<string, string> {
    const map = new Map<string, string>();
    const raw = headers.get('cookie');
    if (!raw) return map;

    for (const part of raw.split(';')) {
        const eqIndex = part.indexOf('=');
        if (eqIndex <= 0) continue;
        const name = part.slice(0, eqIndex).trim();
        const rawVal = part.slice(eqIndex + 1).trim();
        if (!name || map.has(name)) continue;
        try {
            map.set(name, decodeURIComponent(rawVal));
        } catch {
            map.set(name, rawVal);
        }
    }
    return map;
}

function getCookie(headers: Headers, spec: CookieSpec): string | null {
    return parseCookieHeader(headers).get(spec.name) ?? null;
}

export async function getSignedCookie(
    headers: Headers,
    spec: CookieSpec,
    secret: string,
): Promise<string | null> {
    const raw = getCookie(headers, spec);
    if (!raw) return null;
    return verifySignedValue(raw, secret);
}

/** Removes any prior Set-Cookie entry for `cookieName` so a revoked cookie cannot leak on the wire. */
function scrubSetCookie(resHeaders: Headers, cookieName: string): void {
    const existing = resHeaders.getSetCookie();
    if (existing.length === 0) return;
    const prefix = `${cookieName}=`;
    const kept = existing.filter((entry) => !entry.startsWith(prefix));
    if (kept.length === existing.length) return;
    resHeaders.delete('set-cookie');
    for (const entry of kept) {
        resHeaders.append('set-cookie', entry);
    }
}

function setCookie(
    resHeaders: Headers,
    spec: CookieSpec,
    value: string,
    overrideMaxAge?: number,
): void {
    scrubSetCookie(resHeaders, spec.name);
    resHeaders.append(
        'set-cookie',
        serializeCookie(spec.name, value, {
            ...spec.attributes,
            maxAge: overrideMaxAge ?? spec.attributes.maxAge,
        }),
    );
}

export async function setSignedCookie(
    resHeaders: Headers,
    spec: CookieSpec,
    value: string,
    secret: string,
    overrideMaxAge?: number,
): Promise<void> {
    const sig = await signValue(value, secret);
    setCookie(resHeaders, spec, `${value}.${sig}`, overrideMaxAge);
}

export function expireCookie(resHeaders: Headers, spec: CookieSpec): void {
    scrubSetCookie(resHeaders, spec.name);
    resHeaders.append(
        'set-cookie',
        serializeCookie(spec.name, '', { ...spec.attributes, maxAge: 0 }),
    );
}
