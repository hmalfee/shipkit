import type { Deps, UserBase } from '../types';

import { AuthError } from '../errors';
import { requireSession } from '../session';

export function createProfile<TUser extends UserBase>(deps: Deps<TUser>) {
    return {
        async updateUser(body: { name: string }) {
            const { session } = await requireSession(deps);
            const updated = await deps.db.updateUser(session.userId, {
                name: body.name,
            });
            if (!updated) {
                throw new AuthError('INTERNAL_ERROR', 'Failed to update user.');
            }
            await deps.redis.updateUserInSessions(updated.id, updated);
            return { user: updated };
        },
    };
}
