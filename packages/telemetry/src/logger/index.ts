import { configureSync, getLogger } from '@logtape/logtape';

import type { Logger } from '@logtape/logtape';

import { createConsoleSink } from './sinks';

export interface AppLogger extends Logger {
    local: Logger;
    ops: Logger;
}

export type { Logger };

/**
 * Production logging behavior (after `initTelemetry()` configures sinks):
 *
 * | Logger        | Env  | Console | OTEL | Levels |
 * |---------------|------|---------|------|--------|
 * | logger        | dev  | yes     | yes  | all    |
 * | logger        | prod | no      | warn+| —      |
 * | logger.local  | any  | yes     | no   | all    |
 * | logger.ops    | any  | yes     | yes  | all    |
 *
 * `logger.local` is pre-configured on import so scripts work without `initTelemetry()`.
 */

const isBrowser = typeof window !== 'undefined';

export const logger: AppLogger = Object.assign(getLogger(), {
    local: getLogger(['local']),
    ops: getLogger(['ops']),
});

configureSync({
    sinks: { console: createConsoleSink(isBrowser ? console : undefined) },
    loggers: [
        {
            category: ['local'],
            sinks: ['console'],
            lowestLevel: 'debug',
            parentSinks: 'override',
        },
        {
            category: ['logtape', 'meta'],
            sinks: ['console'],
            lowestLevel: 'warning',
        },
    ],
});
