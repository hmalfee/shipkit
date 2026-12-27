'use client';

import { useState } from 'react';

import { syncIdentity } from '@shipkit/posthog';
import { QueryDevtools } from '@shipkit/rpc/react/devtools';
import { Toaster } from '@shipkit/ui/components/sonner';
import { TooltipProvider } from '@shipkit/ui/components/tooltip';

import { api, APIProvider } from '@/lib/api/client';
import { createQueryClient } from '@/lib/api/query-client';

import { ThemeProvider } from './theme-provider';

function AuthIdentitySync() {
    api.auth.me.useSubscribe((user) => syncIdentity(user?.id));
    return null;
}

export default function Providers({ children }: { children: React.ReactNode }) {
    const [queryClient] = useState(() => createQueryClient());

    return (
        <APIProvider queryClient={queryClient}>
            <AuthIdentitySync />
            <ThemeProvider
                attribute="class"
                defaultTheme="system"
                enableSystem
                disableTransitionOnChange
            >
                <TooltipProvider>{children}</TooltipProvider>
                <Toaster richColors />
            </ThemeProvider>
            <QueryDevtools initialIsOpen={false} />
        </APIProvider>
    );
}
