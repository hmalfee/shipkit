import type { Route } from 'next';

/**
 * The search param name carrying the post-auth redirect target.
 */
export const REDIRECT_PARAM = 'next';

/** Sign-in page route; checked against Next.js typedRoutes. */
export const AUTH_PATH = '/auth' satisfies Route;

/** Popup callback route mounted by `app/auth/[...slug]/route.ts`. */
export const OAUTH_POPUP_CALLBACK_PATH = '/auth/callback';
