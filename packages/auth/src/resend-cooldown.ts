import type { Deps } from './types';

import { AuthError } from './errors';

export async function enforceResendCooldown(
    deps: Pick<Deps, 'redis'>,
    key: string,
    intervalSeconds: number,
): Promise<void> {
    const acquired = await deps.redis.acquireLock(key, intervalSeconds);
    if (!acquired) {
        throw new AuthError(
            'RESEND_COOLDOWN',
            'Please wait a few seconds before requesting another email.',
        );
    }
}
