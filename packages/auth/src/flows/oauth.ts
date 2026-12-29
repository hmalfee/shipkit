import { z } from 'zod';

import type {
    AccountBase,
    Deps,
    OAuthProviderId,
    RedirectResult,
    UserBase,
} from '../types';

import { normalizeEmail, sanitizeEmail } from '../email-validation';
import { appendRedirectError } from '../errors';
import { resolveOAuthProviders } from '../oauth/providers';
import {
    consumeOAuthState,
    createOAuthState,
    OAuthStateError,
} from '../oauth/state';
import { assertFormCsrf, assertSafeRedirectURL } from '../security';
import { issueSession } from '../session';

const OAUTH_CALLBACK_ERROR_CODES = {
    StateNotFound: 'state_not_found',
    StateInvalid: 'state_invalid',
    StateMismatch: 'state_mismatch',
    AccessDenied: 'access_denied',
    ProviderError: 'provider_error',
    NoCode: 'no_code',
    InvalidCode: 'invalid_code',
    UnableToGetUserInfo: 'unable_to_get_user_info',
    InvalidEmail: 'invalid_email',
    UserNotFound: 'user_not_found',
    AccountNotLinked: 'account_not_linked',
} as const;

export type OAuthCallbackErrorCode =
    (typeof OAUTH_CALLBACK_ERROR_CODES)[keyof typeof OAUTH_CALLBACK_ERROR_CODES];

export function createOAuth<
    TUser extends UserBase,
    TAccount extends AccountBase,
>(deps: Deps<TUser, TAccount>) {
    async function signIn(body: {
        provider: OAuthProviderId;
        callbackURL?: string;
        errorCallbackURL?: string;
    }) {
        assertFormCsrf(deps.reqHeaders, deps.config.trustedOrigins);

        const providers = resolveOAuthProviders(deps.config.oauth);
        const provider = providers[body.provider];
        const callbackURL =
            assertSafeRedirectURL(
                body.callbackURL,
                deps.config.trustedOrigins,
            ) ?? '/';
        const errorCallbackURL = assertSafeRedirectURL(
            body.errorCallbackURL,
            deps.config.trustedOrigins,
        );

        const { state, codeVerifier } = await createOAuthState(deps, {
            callbackURL,
            errorCallbackURL,
        });

        const url = await provider.createAuthorizationURL({
            state,
            codeVerifier,
        });
        return { url: url.toString(), redirect: true };
    }

    async function callback(input: {
        provider: OAuthProviderId;
        query: {
            code?: string;
            state?: string;
            error?: string;
            error_description?: string;
        };
    }): Promise<RedirectResult> {
        let stateData;
        try {
            stateData = await consumeOAuthState(deps, input.query.state);
        } catch (err) {
            if (err instanceof OAuthStateError) {
                return {
                    redirectTo: appendRedirectError(
                        err.errorCallbackURL ?? '/',
                        err.code,
                    ),
                    success: false,
                };
            }
            throw err;
        }

        const errorCallbackURL =
            stateData.errorCallbackURL ?? stateData.callbackURL;
        if (input.query.error) {
            return {
                redirectTo: appendRedirectError(
                    errorCallbackURL,
                    input.query.error ===
                        OAUTH_CALLBACK_ERROR_CODES.AccessDenied
                        ? OAUTH_CALLBACK_ERROR_CODES.AccessDenied
                        : OAUTH_CALLBACK_ERROR_CODES.ProviderError,
                ),
                success: false,
            };
        }
        if (!input.query.code) {
            return {
                redirectTo: appendRedirectError(
                    errorCallbackURL,
                    OAUTH_CALLBACK_ERROR_CODES.NoCode,
                ),
                success: false,
            };
        }

        const provider = resolveOAuthProviders(deps.config.oauth)[
            input.provider
        ];

        let tokens;
        try {
            tokens = await provider.exchangeCode({
                code: input.query.code,
                codeVerifier: stateData.codeVerifier,
            });
        } catch {
            return {
                redirectTo: appendRedirectError(
                    errorCallbackURL,
                    OAUTH_CALLBACK_ERROR_CODES.InvalidCode,
                ),
                success: false,
            };
        }

        const info = provider.getUserInfo(tokens);
        if (!info) {
            return {
                redirectTo: appendRedirectError(
                    errorCallbackURL,
                    OAUTH_CALLBACK_ERROR_CODES.UnableToGetUserInfo,
                ),
                success: false,
            };
        }

        const parsedEmail = z.email().safeParse(info.email);
        if (!parsedEmail.success) {
            return {
                redirectTo: appendRedirectError(
                    errorCallbackURL,
                    OAUTH_CALLBACK_ERROR_CODES.InvalidEmail,
                ),
                success: false,
            };
        }

        const sanitized = sanitizeEmail(parsedEmail.data);
        const normalized = normalizeEmail(sanitized);

        // 1. Existing provider account -> sign in directly.
        const existingAccount = await deps.db.findAccountByKey(
            provider.id,
            info.providerAccountId,
        );

        let user: TUser | null = null;
        if (existingAccount) {
            user = await deps.db.findUserById(existingAccount.userId);
            if (!user) {
                return {
                    redirectTo: appendRedirectError(
                        errorCallbackURL,
                        OAUTH_CALLBACK_ERROR_CODES.UserNotFound,
                    ),
                    success: false,
                };
            }
        } else {
            // 2. Existing user with same normalized email -> link ONLY if both sides verified.
            const existingUser = await deps.db.findUserByEmail(normalized);
            if (existingUser) {
                if (!info.emailVerified || !existingUser.emailVerified) {
                    return {
                        redirectTo: appendRedirectError(
                            errorCallbackURL,
                            OAUTH_CALLBACK_ERROR_CODES.AccountNotLinked,
                        ),
                        success: false,
                    };
                }
                // No OAuth tokens persisted: used solely for initial verification.
                await deps.db.createAccount({
                    userId: existingUser.id,
                    providerId: provider.id,
                    accountId: info.providerAccountId,
                });
                user = existingUser;
            } else {
                // 3. Brand-new user -> atomic user + account creation.
                const created = await deps.db.createUserWithAccount(
                    {
                        email: normalized,
                        displayEmail: sanitized,
                        name:
                            info.name || (sanitized.split('@')[0] ?? sanitized),
                        emailVerified: info.emailVerified,
                        image: info.image,
                    },
                    {
                        providerId: provider.id,
                        accountId: info.providerAccountId,
                    },
                );
                user = created.user;
            }
        }

        await issueSession(deps, user);
        return { redirectTo: stateData.callbackURL, success: true };
    }

    return { oauth: { signIn, callback } };
}
