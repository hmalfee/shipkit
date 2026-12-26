import type { AccountBase, ChangeEmailStage, Deps, UserBase } from '../types';

import { constantTimeEqual, generateRandomString } from '../crypto';
import {
    normalizeEmail,
    runEmailValidationPipeline,
} from '../email-validation';
import { AuthError } from '../errors';
import { enforceResendCooldown } from '../resend-cooldown';
import { requireSession } from '../session';
import { isPgUniqueViolation } from '../store/drizzle';

const OTP_ALPHABET = '0123456789';

type QuotaData = {
    count: number;
    windowStart: number;
    lastChangeAt?: number;
};

type RequestValue = {
    phase: ChangeEmailStage;
    code?: { otp: string; attempts: number; email?: string };
    sends: number;
    lastSentAt?: number;
};

const quotaKey = (userId: string) => `change-email-quota:${userId}`;
const requestKey = (userId: string) => `change-email-request:${userId}`;
const cooldownKey = (userId: string) =>
    `change-email-resend-cooldown:${userId}`;

export function createChangeEmail<
    TUser extends UserBase,
    TAccount extends AccountBase,
>(deps: Deps<TUser, TAccount>) {
    async function getQuotaBlock(userId: string) {
        const { windowDays, maxPerWindow, cooldownHours } =
            deps.config.changeEmail;
        const windowMs = windowDays * 24 * 60 * 60 * 1000;
        const cooldownMs = cooldownHours * 60 * 60 * 1000;

        const row = await deps.redis.getVerification(quotaKey(userId));
        if (!row) return null;

        const quota = JSON.parse(row.value) as QuotaData;
        const now = Date.now();
        const windowEnd = quota.windowStart + windowMs;
        const limitUntil =
            now < windowEnd && quota.count >= maxPerWindow ? windowEnd : 0;
        const cooldownUntil = quota.lastChangeAt
            ? quota.lastChangeAt + cooldownMs
            : 0;

        const until = Math.max(limitUntil, cooldownUntil);
        if (until <= now) return null;

        return {
            until,
            reason:
                limitUntil >= cooldownUntil
                    ? ('LIMIT_REACHED' as const)
                    : ('COOLDOWN' as const),
        };
    }

    async function assertNoQuotaBlock(userId: string) {
        const block = await getQuotaBlock(userId);
        if (!block) return;
        throw new AuthError(
            'CHANGE_EMAIL_QUOTA_EXCEEDED',
            block.reason === 'LIMIT_REACHED'
                ? 'Email change limit reached.'
                : 'Please wait before changing your email again.',
        );
    }

    async function recordCompletedChange(userId: string) {
        const { windowDays, cooldownHours } = deps.config.changeEmail;
        const windowMs = windowDays * 24 * 60 * 60 * 1000;
        const cooldownMs = cooldownHours * 60 * 60 * 1000;

        const now = Date.now();
        const existingRow = await deps.redis.getVerification(quotaKey(userId));
        const existing = existingRow
            ? (JSON.parse(existingRow.value) as QuotaData)
            : null;

        const next: QuotaData =
            existing && now - existing.windowStart <= windowMs
                ? { ...existing, count: existing.count + 1, lastChangeAt: now }
                : { count: 1, windowStart: now, lastChangeAt: now };

        await deps.redis.setVerification(
            quotaKey(userId),
            JSON.stringify(next),
            new Date(Math.max(next.windowStart + windowMs, now + cooldownMs)),
        );
    }

    async function claimRequest(userId: string) {
        const row = await deps.redis.consumeVerification(requestKey(userId));
        if (!row) return null;
        return {
            value: JSON.parse(row.value) as RequestValue,
            expiresAt: row.expiresAt,
        };
    }

    function storeRequest(
        userId: string,
        request: { value: RequestValue; expiresAt: Date },
    ) {
        return deps.redis.setVerification(
            requestKey(userId),
            JSON.stringify(request.value),
            request.expiresAt,
        );
    }

    async function redeemCode(
        userId: string,
        phase: ChangeEmailStage,
        otp: string,
    ) {
        const request = await claimRequest(userId);
        if (!request) {
            throw phase === 'confirmation'
                ? new AuthError(
                      'INVALID_TOKEN',
                      'Code invalid or expired. Request a new one.',
                  )
                : new AuthError(
                      'CONFIRMATION_REQUIRED',
                      'Confirm your current email first.',
                  );
        }

        const { code, ...rest } = request.value;
        if (request.value.phase !== phase) {
            await storeRequest(userId, request);
            throw new AuthError(
                'CONFIRMATION_REQUIRED',
                'Confirm the code sent to your current email first.',
            );
        }
        if (!code) {
            await storeRequest(userId, request);
            throw new AuthError(
                'INVALID_TOKEN',
                'Code invalid or expired. Request a new one.',
            );
        }

        if (constantTimeEqual(code.otp, otp.trim())) return code;

        const attempts = code.attempts + 1;
        const locked = attempts >= deps.config.otp.allowedAttempts;
        await storeRequest(userId, {
            ...request,
            value: locked ? rest : { ...rest, code: { ...code, attempts } },
        });

        throw locked
            ? new AuthError(
                  'TOO_MANY_ATTEMPTS',
                  'Too many attempts. Please request a new code.',
              )
            : new AuthError('INVALID_TOKEN', 'Code is invalid.');
    }

    // Step 1: send code to CURRENT email
    async function sendConfirmation() {
        const { user } = await requireSession(deps);
        await assertNoQuotaBlock(user.id);
        await enforceResendCooldown(
            deps,
            cooldownKey(user.id),
            deps.config.otp.resendCooldownSeconds,
        );

        await deps.redis.deleteVerification(requestKey(user.id));

        const { length, expiresInMinutes } = deps.config.otp;
        const otp = generateRandomString(length, OTP_ALPHABET);
        await storeRequest(user.id, {
            value: {
                phase: 'confirmation',
                code: { otp, attempts: 0 },
                sends: 0,
            },
            expiresAt: new Date(Date.now() + expiresInMinutes * 60_000),
        });

        await deps.config.runInBackground(
            deps.config.onSendChangeEmail({
                stage: 'confirmation',
                email: user.displayEmail,
                otp,
                expiresInMinutes,
            }),
        );

        return { success: true };
    }

    // Step 2: confirm current email code
    async function submitConfirmation(body: { otp: string }) {
        const { session } = await requireSession(deps);
        await redeemCode(session.userId, 'confirmation', body.otp);

        await storeRequest(session.userId, {
            value: { phase: 'verification', sends: 0 },
            expiresAt: new Date(
                Date.now() + deps.config.otp.expiresInMinutes * 60_000,
            ),
        });

        return { success: true };
    }

    // Step 3: send code to NEW email
    async function sendVerification(body: { newEmail: string }) {
        const { user } = await requireSession(deps);
        const { sanitized, normalized } = await runEmailValidationPipeline(
            body.newEmail,
            deps.db,
        );

        if (normalized === user.email) {
            throw new AuthError(
                'SAME_AS_CURRENT_EMAIL',
                'New email must be different from current email',
            );
        }

        const request = await claimRequest(user.id);
        if (!request) {
            throw new AuthError(
                'CONFIRMATION_REQUIRED',
                'Confirm your current email first.',
            );
        }
        if (request.value.phase !== 'verification') {
            await storeRequest(user.id, request);
            throw new AuthError(
                'CONFIRMATION_REQUIRED',
                'Confirm the code sent to your current email first.',
            );
        }
        if (
            request.value.sends >= deps.config.changeEmail.maxVerificationSends
        ) {
            await storeRequest(user.id, request);
            throw new AuthError(
                'SEND_LIMIT_REACHED',
                'Too many codes requested. Please start over.',
            );
        }

        const now = Date.now();
        const cooldownMs = deps.config.otp.resendCooldownSeconds * 1000;
        if (
            request.value.lastSentAt &&
            now < request.value.lastSentAt + cooldownMs
        ) {
            await storeRequest(user.id, request);
            throw new AuthError(
                'RESEND_COOLDOWN',
                'Please wait a few seconds before requesting another email.',
            );
        }

        const { length, expiresInMinutes } = deps.config.otp;
        const otp = generateRandomString(length, OTP_ALPHABET);
        await storeRequest(user.id, {
            value: {
                phase: 'verification',
                sends: request.value.sends + 1,
                lastSentAt: now,
                code: { email: sanitized, otp, attempts: 0 },
            },
            expiresAt: new Date(now + expiresInMinutes * 60_000),
        });

        await deps.config.runInBackground(
            deps.config.onSendChangeEmail({
                stage: 'verification',
                email: sanitized,
                otp,
                expiresInMinutes,
            }),
        );

        return { success: true };
    }

    // Step 4: verify new email code & apply change
    async function submitVerification(body: { otp: string }) {
        const { user } = await requireSession(deps);
        await assertNoQuotaBlock(user.id);

        const code = await redeemCode(user.id, 'verification', body.otp);
        const sanitized = code.email!;
        const normalized = normalizeEmail(sanitized);
        const previousEmail = user.displayEmail;

        // Checked only after the code is proven (prevents email enumeration).
        if (await deps.db.findUserByEmail(normalized)) {
            throw new AuthError(
                'EMAIL_ALREADY_EXISTS',
                'Email already exists. Please start over with a different email.',
            );
        }

        let updatedUser;
        try {
            updatedUser = await deps.db.updateUser(user.id, {
                email: normalized,
                displayEmail: sanitized,
                emailVerified: true,
            });
        } catch (err) {
            if (isPgUniqueViolation(err)) {
                throw new AuthError(
                    'EMAIL_ALREADY_EXISTS',
                    'Email already exists. Please start over with a different email.',
                    { cause: err },
                );
            }
            throw err;
        }

        if (!updatedUser) {
            throw new AuthError(
                'INTERNAL_ERROR',
                'Failed to update user email.',
            );
        }

        await deps.redis.updateUserInSessions(updatedUser.id, updatedUser);
        await recordCompletedChange(user.id);

        await deps.config.runInBackground(
            deps.config.onSendChangeEmail({
                stage: 'notification',
                email: previousEmail,
                newEmail: sanitized,
            }),
        );

        return { success: true };
    }

    async function getStatus() {
        const { session } = await requireSession(deps);
        const block = await getQuotaBlock(session.userId);
        return block ? { disallowedUntil: block.until } : null;
    }

    return {
        changeEmail: {
            sendConfirmation,
            submitConfirmation,
            sendVerification,
            submitVerification,
            getStatus,
        },
    };
}
