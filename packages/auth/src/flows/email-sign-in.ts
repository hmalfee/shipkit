import type { AccountBase, Deps, RedirectResult, UserBase } from '../types';

import { constantTimeEqual, generateRandomString } from '../crypto';
import { runEmailValidationPipeline } from '../email-validation';
import { appendRedirectError, AuthError } from '../errors';
import { enforceResendCooldown } from '../resend-cooldown';
import { assertFormCsrf, assertSafeRedirectURL } from '../security';
import { issueSession } from '../session';

const OTP_ALPHABET = '0123456789';
const TOKEN_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

const otpKey = (normalized: string) => `email-auth-otp:${normalized}`;
const tokenKey = (token: string) => `email-auth-token:${token}`;
const cooldownKey = (normalized: string) =>
    `email-auth-resend-cooldown:${normalized}`;

const EMAIL_SIGN_IN_ERROR_CODES = {
    InvalidToken: 'invalid_token',
} as const;

export type EmailSignInErrorCode =
    (typeof EMAIL_SIGN_IN_ERROR_CODES)[keyof typeof EMAIL_SIGN_IN_ERROR_CODES];

type OTPValue = { otp: string; token: string; attempts: number };
type TokenValue = {
    email: string;
};

export function createEmailSignIn<
    TUser extends UserBase,
    TAccount extends AccountBase,
>(deps: Deps<TUser, TAccount>) {
    async function findOrCreateEmailUser(
        normalizedEmail: string,
        sanitizedEmail: string,
    ): Promise<TUser> {
        const existing = await deps.db.findUserByEmail(normalizedEmail);
        if (existing) {
            if (!existing.emailVerified) {
                return (
                    (await deps.db.revokeUnprovenAccountAccess(
                        existing.id,
                        deps.redis,
                    )) ?? existing
                );
            }
            return existing;
        }

        const { user } = await deps.db.createUserWithAccount(
            {
                email: normalizedEmail,
                displayEmail: sanitizedEmail,
                name: sanitizedEmail.split('@')[0] ?? sanitizedEmail,
                emailVerified: true,
            },
            { providerId: 'email-auth', accountId: normalizedEmail },
        );
        return user;
    }

    async function send(body: {
        email: string;
        callbackURL?: string;
        errorCallbackURL?: string;
    }) {
        assertFormCsrf(deps.reqHeaders, deps.config.trustedOrigins);

        const callbackURL =
            assertSafeRedirectURL(
                body.callbackURL,
                deps.config.trustedOrigins,
            ) ?? '/';
        const errorCallbackURL = assertSafeRedirectURL(
            body.errorCallbackURL,
            deps.config.trustedOrigins,
        );

        const { sanitized, normalized } = await runEmailValidationPipeline(
            body.email,
            deps.db,
        );

        const { length, expiresInMinutes, resendCooldownSeconds } =
            deps.config.otp;
        await enforceResendCooldown(
            deps,
            cooldownKey(normalized),
            resendCooldownSeconds,
        );

        const otp = generateRandomString(length, OTP_ALPHABET);
        const token = generateRandomString(32, TOKEN_ALPHABET);
        const expiresAt = new Date(Date.now() + expiresInMinutes * 60_000);

        await Promise.all([
            deps.redis.setVerification(
                otpKey(normalized),
                JSON.stringify({
                    otp,
                    token,
                    attempts: 0,
                } satisfies OTPValue),
                expiresAt,
            ),
            deps.redis.setVerification(
                tokenKey(token),
                JSON.stringify({
                    email: sanitized,
                } satisfies TokenValue),
                expiresAt,
            ),
        ]);

        const magicLinkUrl = new URL(deps.config.emailSignIn.verifyURL);
        magicLinkUrl.searchParams.set('token', token);
        if (callbackURL !== '/') {
            magicLinkUrl.searchParams.set('callbackURL', callbackURL);
        }
        if (errorCallbackURL && errorCallbackURL !== callbackURL) {
            magicLinkUrl.searchParams.set('errorCallbackURL', errorCallbackURL);
        }

        await deps.config.runInBackground(
            deps.config.onSendSignInEmail({
                email: sanitized,
                otp,
                magicLink: { token, url: magicLinkUrl.toString() },
                expiresInMinutes,
            }),
        );

        return { success: true };
    }

    async function verifyOtp(body: { email: string; otp: string }) {
        const { sanitized, normalized } = await runEmailValidationPipeline(
            body.email,
            deps.db,
        );

        const consumed = await deps.redis.consumeVerification(
            otpKey(normalized),
        );
        if (!consumed) {
            throw new AuthError(
                'INVALID_TOKEN',
                'Code invalid or expired. Request a new one.',
            );
        }

        const {
            otp: storedOtp,
            token,
            attempts,
        } = JSON.parse(consumed.value) as OTPValue;

        if (attempts >= deps.config.otp.allowedAttempts) {
            throw new AuthError(
                'TOO_MANY_ATTEMPTS',
                'Too many attempts. Please request a new OTP and try again.',
            );
        }

        if (!constantTimeEqual(storedOtp, body.otp.trim())) {
            await deps.redis.setVerification(
                otpKey(normalized),
                JSON.stringify({
                    otp: storedOtp,
                    token,
                    attempts: attempts + 1,
                } satisfies OTPValue),
                consumed.expiresAt,
            );
            throw new AuthError('INVALID_TOKEN', 'Code is invalid.');
        }

        const user = await findOrCreateEmailUser(normalized, sanitized);

        await issueSession(deps, user);

        // Best-effort invalidation of sibling magic link.
        await deps.redis
            .deleteVerification(tokenKey(token))
            .catch(() => undefined);

        return {
            user: {
                id: user.id,
                name: user.name,
                email: user.displayEmail,
            },
        };
    }

    async function verifyMagicLink(query: {
        token: string;
        callbackURL?: string;
        errorCallbackURL?: string;
    }): Promise<RedirectResult> {
        const safeCallbackURL =
            assertSafeRedirectURL(
                query.callbackURL,
                deps.config.trustedOrigins,
            ) ?? '/';
        const safeErrorCallbackURL = assertSafeRedirectURL(
            query.errorCallbackURL,
            deps.config.trustedOrigins,
        );

        const consumed = await deps.redis.consumeVerification(
            tokenKey(query.token),
        );
        if (!consumed) {
            return {
                redirectTo: appendRedirectError(
                    safeErrorCallbackURL ?? safeCallbackURL,
                    EMAIL_SIGN_IN_ERROR_CODES.InvalidToken,
                ),
                success: false,
            };
        }

        const payload = JSON.parse(consumed.value) as TokenValue;
        const { sanitized, normalized } = await runEmailValidationPipeline(
            payload.email,
            deps.db,
        );

        const user = await findOrCreateEmailUser(normalized, sanitized);

        await issueSession(deps, user);

        // Best-effort invalidation of sibling OTP.
        await deps.redis
            .deleteVerification(otpKey(normalized))
            .catch(() => undefined);

        return { redirectTo: safeCallbackURL, success: true };
    }

    return { emailSignIn: { send, verifyOtp, verifyMagicLink } };
}
