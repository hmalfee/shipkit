import { COMMON_ERROR_STATUSES, ResponseError } from '@orpc/client';

export const STATUS_TO_CODE: Record<
    number,
    keyof typeof COMMON_ERROR_STATUSES
> = Object.fromEntries(
    Object.entries(COMMON_ERROR_STATUSES).map(([code, status]) => [
        status,
        code as keyof typeof COMMON_ERROR_STATUSES,
    ]),
);

export function getRPCErrorStatus(error: {
    readonly code: string;
    readonly cause?: unknown;
}): number {
    if (error.cause instanceof ResponseError) {
        return error.cause.response.status;
    }
    return (
        COMMON_ERROR_STATUSES[
            error.code as keyof typeof COMMON_ERROR_STATUSES
        ] ?? 500
    );
}
