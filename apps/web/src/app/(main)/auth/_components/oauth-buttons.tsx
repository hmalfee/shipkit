'use client';

import { AlertCircleIcon, Loader2 } from 'lucide-react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import {
    OAUTH_POPUP_ERROR_CODES,
    POPUP_SIZES,
    useOAuthPopup,
} from '@shipkit/auth/oauth-popup/react';
import { OAUTH_PROVIDERS } from '@shipkit/shared/constants';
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
import type { OAUTH_PROVIDER_IDS } from '@shipkit/shared/constants';

import { useAuthRedirect } from './auth-redirect-context';

type OAuthProviderId = (typeof OAUTH_PROVIDER_IDS)[number];
type OAuthErrorCode = OAuthPopupErrorCode | OAuthCallbackErrorCode;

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
    [OAUTH_POPUP_ERROR_CODES.Closed]: {
        title: 'Sign-in cancelled',
        description: 'The sign-in window was closed before you finished.',
    },
    [OAUTH_POPUP_ERROR_CODES.Blocked]: {
        title: 'Popup blocked',
        description:
            'Your browser blocked the sign-in window. Allow popups for this site and try again.',
    },
    [OAUTH_POPUP_ERROR_CODES.Timeout]: SESSION_EXPIRED_COPY,
    [OAUTH_POPUP_ERROR_CODES.UrlError]: {
        title: "Couldn't start sign-in",
        description: 'We could not reach the provider. Please try again.',
    },
    [OAUTH_POPUP_ERROR_CODES.Failed]: GENERIC_FAILURE_COPY,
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

// Providers whose default.svg is dark and vanishes on dark backgrounds
const INVERT_IN_DARK = new Set<OAuthProviderId>([]);

export function OAuthButtons() {
    const router = useRouter();
    const redirectPath = useAuthRedirect();
    // @see [OAuth Popup Flow] Opens the OAuth login popup and listens for the success message from the callback page to complete the sign-in.
    const { openOAuthPopup, error } = useOAuthPopup({
        callbackPath: OAUTH_POPUP_CALLBACK_PATH,
    });
    const [pendingProvider, setPendingProvider] =
        useState<OAuthProviderId | null>(null);

    const oauthSignInMutation = api.auth.oauth.signIn.useMutation();

    const handleOAuthClick = async (provider: OAuthProviderId) => {
        setPendingProvider(provider);

        const result = await openOAuthPopup(
            () =>
                oauthSignInMutation
                    .mutateAsync({
                        params: { provider },
                        body: { callbackURL: OAUTH_POPUP_CALLBACK_PATH },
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

            {Object.entries(OAUTH_PROVIDERS).map(([key, value]) => (
                <Button
                    key={key}
                    onClick={() => handleOAuthClick(value)}
                    disabled={oneAuthInProgress}
                    variant="outline"
                    className="w-full"
                >
                    {pendingProvider === value ? (
                        <Loader2 className="animate-spin" />
                    ) : (
                        <Image
                            src={`https://cdn.jsdelivr.net/gh/glincker/thesvg@main/public/icons/${value}/default.svg`}
                            alt=""
                            width={16}
                            height={16}
                            priority
                            className={cn(
                                'size-4',
                                INVERT_IN_DARK.has(value) && 'dark:invert',
                            )}
                            aria-hidden="true"
                        />
                    )}
                    <span>
                        {pendingProvider === value
                            ? `Connecting to ${key}...`
                            : `Continue with ${key}`}
                    </span>
                </Button>
            ))}
        </div>
    );
}
