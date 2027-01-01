export function formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

export function formatErrorStack(err: unknown): string {
    return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

export function getErrorCode(err: unknown): unknown {
    return err && typeof err === 'object' && 'code' in err ? err.code : null;
}
