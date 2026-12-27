import { COMMON_ERROR_STATUSES, ORPCError, ResponseError } from '@orpc/client';

import type { ORPCErrorCode, ORPCErrorOptions } from '@orpc/client';
import type {
    AnySchema,
    ErrorMap,
    ErrorMapItem,
    InferSchemaOutput,
} from '@orpc/contract';

const RPC_ERROR_CONSTRUCTORS_SYMBOL = Symbol.for(
    'SHIPKIT_RPC_ERROR_CONSTRUCTORS',
);

type ConstructorSet = WeakSet<object>;

function getRegistry(): ConstructorSet {
    const g = globalThis as Record<symbol, ConstructorSet | undefined>;
    g[RPC_ERROR_CONSTRUCTORS_SYMBOL] ??= new WeakSet();
    return g[RPC_ERROR_CONSTRUCTORS_SYMBOL];
}

export type RPCErrorInit<TData> = ORPCErrorOptions<TData> & {
    status?: number;
};

/**
 * Typed RPC error carrying `code`, `status`, `message`, optional `data`,
 * plus `isClientError` / `isServerError` helpers directly on the instance.
 *
 * Extends `ORPCError` so `@orpc/*` internals continue to recognize it, while
 * registering its own cross-context constructor set so `instanceof RPCError`
 * works across separate module graphs (e.g. Next.js SSR).
 */
export class RPCError<
    TCode extends ORPCErrorCode = ORPCErrorCode,
    TData = unknown,
> extends ORPCError<TCode, TData> {
    static {
        getRegistry().add(RPCError);
    }

    readonly status: number;

    constructor(code: TCode, options?: RPCErrorInit<TData>) {
        // Cast is needed because MaybeOptionalOptions is conditional on generic TData.
        super(
            code,
            ...((options === undefined ? [] : [options]) as unknown as [
                ORPCErrorOptions<TData>,
            ]),
        );
        this.status =
            options?.status ??
            (options?.cause instanceof ResponseError
                ? options.cause.response.status
                : (COMMON_ERROR_STATUSES[
                      code as keyof typeof COMMON_ERROR_STATUSES
                  ] ?? 500));
    }

    get isClientError(): boolean {
        return this.status < 500;
    }

    get isServerError(): boolean {
        return this.status >= 500;
    }

    static override [Symbol.hasInstance](instance: unknown): boolean {
        const registry = getRegistry();
        if (!registry.has(this)) return super[Symbol.hasInstance](instance);
        let proto: unknown =
            typeof instance === 'object' && instance !== null
                ? Object.getPrototypeOf(instance)
                : null;
        while (proto !== null && typeof proto === 'object') {
            const ctor: unknown = (proto as { constructor?: unknown })
                .constructor;
            if (typeof ctor === 'function' && registry.has(ctor)) return true;
            proto = Object.getPrototypeOf(proto);
        }
        return false;
    }
}

export type RPCErrorFromErrorMap<TErrorMap extends ErrorMap> = {
    [K in keyof TErrorMap]-?: Exclude<
        TErrorMap[K],
        undefined
    > extends infer I extends ErrorMapItem
        ? RPCError<
              K & ORPCErrorCode,
              I['data'] extends AnySchema
                  ? InferSchemaOutput<I['data']>
                  : unknown
          >
        : never;
}[keyof TErrorMap];
