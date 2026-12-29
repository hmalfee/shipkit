/**
 * Lifetime of an in-flight OAuth attempt in seconds. Shared by the server's
 * Redis state / state cookie and the client popup's nonce cookie & timeout.
 */
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;
