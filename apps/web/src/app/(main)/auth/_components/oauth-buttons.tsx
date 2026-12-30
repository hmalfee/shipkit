'use client';

import { AlertCircleIcon, Loader2 } from 'lucide-react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { POPUP_SIZES, useOAuthPopup } from '@shipkit/auth/oauth-popup/react';
import {
    Alert,
    AlertDescription,
    AlertTitle,
} from '@shipkit/ui/components/alert';
import { Button } from '@shipkit/ui/components/button';
import { cn } from '@shipkit/ui/lib/utils';

import { api } from '@/lib/api/client';
import { OAUTH_POPUP_CALLBACK_PATH } from '@/lib/constants';

import type { OAuthCallbackErrorCode } from '@shipkit/auth';
import type { OAuthPopupErrorCode } from '@shipkit/auth/oauth-popup/react';

import { useAuthRedirect } from './auth-redirect-context';

type OAuthProvider =
    (typeof api.auth.oauth.signIn.$inferInput)['params']['provider'];
type OAuthErrorCode = OAuthPopupErrorCode | OAuthCallbackErrorCode;

interface OAuthProviderMeta {
    label: string;
    invertInDark?: boolean;
}

// Set invertInDark: true for providers whose default.svg is dark and vanishes on dark backgrounds
const OAUTH_PROVIDER_META: Record<OAuthProvider, OAuthProviderMeta> = {
    google: { label: 'Google' },
};

interface OAuthErrorCopy {
    title: string;
    description: string;
}

const SESSION_EXPIRED_COPY: OAuthErrorCopy = {
    title: 'Sign-in session expired',
    description: 'The sign-in window stayed open too long. Please try again.',
};

const GENERIC_FAILURE_COPY: OAuthErrorCopy = {
    title: 'Sign-in failed',
    description: 'Something went wrong while signing you in. Please try again.',
};

const OAUTH_ERROR_COPY: Record<OAuthErrorCode, OAuthErrorCopy> = {
    popup_closed: {
        title: 'Sign-in cancelled',
        description: 'The sign-in window was closed before you finished.',
    },
    popup_blocked: {
        title: 'Popup blocked',
        description:
            'Your browser blocked the sign-in window. Allow popups for this site and try again.',
    },
    popup_timeout: SESSION_EXPIRED_COPY,
    url_error: {
        title: "Couldn't start sign-in",
        description: 'We could not reach the provider. Please try again.',
    },
    authentication_failed: GENERIC_FAILURE_COPY,
    access_denied: {
        title: 'Sign-in cancelled',
        description: 'You cancelled sign-in before it finished.',
    },
    account_not_linked: {
        title: "Couldn't link this sign-in automatically",
        description:
            'An account with this email already exists. Please sign in with your email instead.',
    },
    invalid_email: {
        title: 'Email unavailable',
        description:
            "The provider didn't return a valid email address. Please sign in with your email instead.",
    },
    state_not_found: SESSION_EXPIRED_COPY,
    state_invalid: SESSION_EXPIRED_COPY,
    state_mismatch: SESSION_EXPIRED_COPY,
    provider_error: GENERIC_FAILURE_COPY,
    no_code: GENERIC_FAILURE_COPY,
    invalid_code: GENERIC_FAILURE_COPY,
    unable_to_get_user_info: GENERIC_FAILURE_COPY,
    user_not_found: GENERIC_FAILURE_COPY,
};

export function OAuthButtons() {
    const router = useRouter();
    const redirectPath = useAuthRedirect();
    // @see [OAuth Popup Flow] Opens the OAuth login popup and listens for the success message from the callback page to complete the sign-in.
    const { openOAuthPopup, error } = useOAuthPopup({
        callbackPath: OAUTH_POPUP_CALLBACK_PATH,
    });
    const [pendingProvider, setPendingProvider] =
        useState<OAuthProvider | null>(null);

    const oauthSignInMutation = api.auth.oauth.signIn.useMutation();

    const handleOAuthClick = async (provider: OAuthProvider) => {
        setPendingProvider(provider);

        const result = await openOAuthPopup(
            (callbackURL) =>
                oauthSignInMutation
                    .mutateAsync({
                        params: { provider },
                        body: { callbackURL },
                    })
                    .then((data) => data.url),
            POPUP_SIZES.compact,
        );

        if (result.success) {
            // No need to invalidate `auth.me`, our app already has
            // a layout for protected routes that will fetch `auth.me`
            // on the server and hydrate it on the client; invalidating
            // here would make two redundant calls.
            router.replace(redirectPath);
        } else {
            setPendingProvider(null);
        }
    };

    const oneAuthInProgress =
        oauthSignInMutation.isPending || !!pendingProvider;
    const errorCopy = error
        ? Object.hasOwn(OAUTH_ERROR_COPY, error.code)
            ? OAUTH_ERROR_COPY[error.code as OAuthErrorCode]
            : GENERIC_FAILURE_COPY
        : undefined;

    return (
        <div className="flex w-full flex-col space-y-3">
            {errorCopy && (
                <Alert variant="destructive">
                    <AlertCircleIcon />
                    <AlertTitle>{errorCopy.title}</AlertTitle>
                    <AlertDescription>{errorCopy.description}</AlertDescription>
                </Alert>
            )}

            {(Object.keys(OAUTH_PROVIDER_META) as OAuthProvider[]).map(
                (provider) => {
                    const { label, invertInDark } =
                        OAUTH_PROVIDER_META[provider];
                    return (
                        <Button
                            key={provider}
                            onClick={() => handleOAuthClick(provider)}
                            disabled={oneAuthInProgress}
                            variant="outline"
                            className="w-full"
                        >
                            {pendingProvider === provider ? (
                                <Loader2 className="animate-spin" />
                            ) : (
                                <Image
                                    src={`https://cdn.jsdelivr.net/gh/glincker/thesvg@main/public/icons/${provider}/default.svg`}
                                    alt=""
                                    width={16}
                                    height={16}
                                    priority
                                    className={cn(
                                        'size-4',
                                        invertInDark && 'dark:invert',
                                    )}
                                    aria-hidden="true"
                                />
                            )}
                            <span>
                                {pendingProvider === provider
                                    ? `Connecting to ${label}...`
                                    : `Continue with ${label}`}
                            </span>
                        </Button>
                    );
                },
            )}
        </div>
    );
}
