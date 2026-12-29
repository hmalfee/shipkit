import { authed, defineRouter, guest, rateLimited } from '../base';

// Route-wide ceiling on emails sent by each route. Per-IP and per-address
// limits don't stop a botnet that rotates both. Tune to peak legitimate volume.
const EMAIL_SEND_GLOBAL = { limit: 500, window: 3600 };

export const auth = defineRouter.auth({
    me: async ({ context }) => {
        if (!context.session) return { status: 200, body: null };
        const { id, name, displayEmail, image, roles } = context.session.user;
        const status = await context.auth.changeEmail.getStatus();
        return {
            status: 200,
            body: {
                id,
                name,
                email: displayEmail,
                image: image ?? null,
                ...(roles.includes('admin') ? { isAdmin: true } : undefined),
                ...(status ? { changeEmailStatus: status } : undefined),
            },
        };
    },
    email: {
        signIn: rateLimited(
            {
                tier: 'MODERATE',
                by: (i) => ({ email: i.body.email }),
                global: EMAIL_SEND_GLOBAL,
            },
            guest(async ({ context, input }) => {
                await context.auth.emailSignIn.send(input.body);
                return { status: 200 };
            }),
        ),
        verify: {
            otp: rateLimited(
                {
                    tier: 'MODERATE',
                    by: (i) => ({ email: i.body.email }),
                    escalate: true,
                },
                guest(async ({ context, input }) => {
                    await context.auth.emailSignIn.verifyOtp(input.body);
                    return { status: 200 };
                }),
            ),
            magicLink: rateLimited(
                { tier: 'RELAXED' },
                guest(async ({ context, input }) => {
                    const { redirectTo, success } =
                        await context.auth.emailSignIn.verifyMagicLink(
                            input.query,
                        );
                    if (!success) {
                        context.logger.warn(
                            '[auth] email-sign-in redirect failed',
                        );
                    }
                    return { status: 302, headers: { location: redirectTo } };
                }),
            ),
        },
    },
    oauth: {
        signIn: rateLimited(
            { tier: 'RELAXED' },
            guest(async ({ context, input }) => {
                const result = await context.auth.oauth.signIn({
                    provider: input.params.provider,
                    callbackURL: input.body.callbackURL,
                    errorCallbackURL: input.body.errorCallbackURL,
                });
                return { status: 200, body: result };
            }),
        ),
        callback: rateLimited(
            { tier: 'RELAXED' },
            guest(async ({ context, input }) => {
                const { redirectTo, success } =
                    await context.auth.oauth.callback({
                        provider: input.params.provider,
                        query: input.query,
                    });
                if (!success) {
                    context.logger.warn('[auth] oauth redirect failed', {
                        provider: input.params.provider,
                    });
                }
                return { status: 302, headers: { location: redirectTo } };
            }),
        ),
    },
    signOut: authed(async ({ context }) => {
        await context.auth.signOut();
        return { status: 204 };
    }),
    changeEmail: {
        confirmation: {
            send: rateLimited(
                { tier: 'STRICT', global: EMAIL_SEND_GLOBAL },
                authed(async ({ context }) => {
                    await context.auth.changeEmail.sendConfirmation();
                    return { status: 200 };
                }),
            ),
            submit: rateLimited(
                { tier: 'MODERATE', escalate: true },
                authed(async ({ context, input }) => {
                    await context.auth.changeEmail.submitConfirmation({
                        otp: input.body.otp,
                    });
                    return { status: 200 };
                }),
            ),
        },
        verification: {
            send: rateLimited(
                {
                    tier: 'STRICT',
                    by: (i) => ({ email: i.body.newEmail }),
                    global: EMAIL_SEND_GLOBAL,
                },
                authed(async ({ context, input }) => {
                    await context.auth.changeEmail.sendVerification({
                        newEmail: input.body.newEmail,
                    });
                    return { status: 200 };
                }),
            ),
            submit: rateLimited(
                { tier: 'MODERATE', escalate: true },
                authed(async ({ context, input }) => {
                    await context.auth.changeEmail.submitVerification({
                        otp: input.body.otp,
                    });
                    return { status: 200 };
                }),
            ),
        },
    },
    updateProfile: rateLimited(
        { tier: 'STANDARD' },
        authed(async ({ context, input }) => {
            await context.auth.updateUser(input.body);
            return { status: 200 };
        }),
    ),
});
