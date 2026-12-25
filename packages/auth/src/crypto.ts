const DEFAULT_ALPHABET =
    'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';
const HMAC_ALGORITHM = { name: 'HMAC', hash: 'SHA-256' } as const;
const SIGNATURE_LENGTH = 44; // base64(32 bytes)

const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

function getHmacKey(secret: string): Promise<CryptoKey> {
    let keyPromise = hmacKeyCache.get(secret);
    if (!keyPromise) {
        keyPromise = crypto.subtle.importKey(
            'raw',
            new TextEncoder().encode(secret),
            HMAC_ALGORITHM,
            false,
            ['sign'],
        );
        hmacKeyCache.set(secret, keyPromise);
    }
    return keyPromise;
}

/**
 * Cryptographically secure random string using rejection sampling
 * so every character in `alphabet` has identical probability.
 */
export function generateRandomString(
    length: number,
    alphabet = DEFAULT_ALPHABET,
): string {
    if (length <= 0) return '';
    const alphabetLen = alphabet.length;
    if (alphabetLen === 0 || alphabetLen > 256) {
        throw new Error('Alphabet length must be between 1 and 256');
    }

    // Largest multiple of alphabetLen <= 256 to avoid modulo bias.
    const limit = Math.floor(256 / alphabetLen) * alphabetLen;
    const result: string[] = [];
    const buf = new Uint8Array(Math.max(length * 2, 32));

    while (result.length < length) {
        crypto.getRandomValues(buf);
        for (let i = 0; i < buf.length && result.length < length; i++) {
            const byte = buf[i]!;
            if (byte < limit) {
                result.push(alphabet[byte % alphabetLen]!);
            }
        }
    }

    return result.join('');
}

/** Constant-time equality comparison for strings and byte buffers. */
export function constantTimeEqual(
    a: ArrayBuffer | Uint8Array | string,
    b: ArrayBuffer | Uint8Array | string,
): boolean {
    const aBuf =
        typeof a === 'string' ? new TextEncoder().encode(a) : new Uint8Array(a);
    const bBuf =
        typeof b === 'string' ? new TextEncoder().encode(b) : new Uint8Array(b);
    let diff = aBuf.length ^ bBuf.length;
    const maxLen = Math.max(aBuf.length, bBuf.length);
    for (let i = 0; i < maxLen; i++) {
        diff |=
            (i < aBuf.length ? aBuf[i]! : 0) ^ (i < bBuf.length ? bBuf[i]! : 0);
    }
    return diff === 0;
}

/** Standard base64 HMAC-SHA256 signature (44 chars). */
export async function signValue(
    value: string,
    secret: string,
): Promise<string> {
    const key = await getHmacKey(secret);
    const sig = await crypto.subtle.sign(
        HMAC_ALGORITHM.name,
        key,
        new TextEncoder().encode(value),
    );
    return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

/** Verifies `${value}.${signature}` (split on last `.`) and returns `value` or `null`. */
export async function verifySignedValue(
    signed: string,
    secret: string,
): Promise<string | null> {
    const sepIndex = signed.lastIndexOf('.');
    if (sepIndex <= 0) return null;

    const value = signed.slice(0, sepIndex);
    const signature = signed.slice(sepIndex + 1);
    if (signature.length !== SIGNATURE_LENGTH) return null;

    const expected = await signValue(value, secret);
    return constantTimeEqual(signature, expected) ? value : null;
}

function base64UrlEncode(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '');
}

export function base64UrlDecode(input: string): Uint8Array {
    const padded = input
        .replaceAll('-', '+')
        .replaceAll('_', '/')
        .padEnd(Math.ceil(input.length / 4) * 4, '=');
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

/** RFC 7636 S256 PKCE code challenge. */
export async function generateCodeChallenge(
    codeVerifier: string,
): Promise<string> {
    const hash = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(codeVerifier),
    );
    return base64UrlEncode(new Uint8Array(hash));
}
