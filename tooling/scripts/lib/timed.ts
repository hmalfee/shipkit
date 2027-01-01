import { chalk, echo } from 'zx';

/** Runs fn and prints how long it took. */
export async function timed<T>(
    label: string,
    fn: () => Promise<T> | T,
): Promise<T> {
    const t0 = Date.now();
    try {
        return await fn();
    } finally {
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        echo(chalk.gray(`  ⏱ ${label}: ${secs}s`));
    }
}
