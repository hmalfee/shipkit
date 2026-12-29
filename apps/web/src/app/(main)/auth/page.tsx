import { AlertCircleIcon } from 'lucide-react';
import { redirect } from 'next/navigation';

import {
    Alert,
    AlertDescription,
    AlertTitle,
} from '@shipkit/ui/components/alert';

import { ssr } from '@/lib/api/server';
import { REDIRECT_PARAM } from '@/lib/constants';
import { sanitizeRedirect } from '@/lib/utils';

import type { EmailSignInErrorCode } from '@shipkit/auth';

import AuthForm from './_components/auth-form';
import { AuthRedirectProvider } from './_components/auth-redirect-context';

const AUTH_ERROR_COPY: Record<
    EmailSignInErrorCode,
    { title: string; description: string }
> = {
    invalid_token: {
        title: 'Sign-in link expired',
        description:
            'This sign-in link is invalid or has already been used. Please request a new one.',
    },
};

export default async function AuthPage({
    searchParams,
}: {
    searchParams: Promise<{
        [REDIRECT_PARAM]?: string | string[];
        error?: string | string[];
    }>;
}) {
    const { [REDIRECT_PARAM]: redirectParam, error: errorParam } =
        await searchParams;
    const redirectPath = sanitizeRedirect(redirectParam);
    const errorCode = Array.isArray(errorParam) ? errorParam[0] : errorParam;
    const errorCopy =
        errorCode && Object.hasOwn(AUTH_ERROR_COPY, errorCode)
            ? AUTH_ERROR_COPY[errorCode as EmailSignInErrorCode]
            : undefined;

    // Already signed in? Skip the form. This also fires after a successful
    // OAuth popup flow, since the opener reloads this same `/auth?next=...`
    // URL once the popup posts back a success message.
    const user = await ssr.auth.me.query();
    if (user) {
        redirect(redirectPath);
    }

    return (
        <div className="container mx-auto max-w-3xl space-y-4 px-4 py-8">
            {errorCopy && (
                <Alert variant="destructive">
                    <AlertCircleIcon />
                    <AlertTitle>{errorCopy.title}</AlertTitle>
                    <AlertDescription>{errorCopy.description}</AlertDescription>
                </Alert>
            )}
            <AuthRedirectProvider redirect={redirectPath}>
                <AuthForm />
            </AuthRedirectProvider>
        </div>
    );
}
