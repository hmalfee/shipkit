import { createTanstackQueryUtils } from '@orpc/tanstack-query';

import type {
    AnySchema,
    ErrorMap,
    InferRouterContractErrorMap,
    ProcedureContract,
    RouterContract,
} from '@orpc/contract';
import type { OpTypeOf } from '../contract/builders';
import type { UnwrapContract } from '../contract/router';
import type { RPCErrorFromErrorMap } from '../error';

import { getOperationMeta } from '../contract/builders';

export type ContractNode = Record<string, unknown>;

export type ProcedureType<T> = OpTypeOf<T>;

export type IsMutation<T> = [ProcedureType<T>] extends ['mutation']
    ? ['mutation'] extends [ProcedureType<T>]
        ? true
        : false
    : false;

export type ErrorOf<T> =
    UnwrapContract<T> extends RouterContract
        ? | RPCErrorFromErrorMap<InferRouterContractErrorMap<UnwrapContract<T>>>
          | (Error & { readonly code?: never })
        : Error;

export type QueryKeyOpts = { input?: unknown } | undefined;
export type QueryKeyFn = (opts?: QueryKeyOpts) => readonly unknown[];

const INPUT_SLOTS = new Set(['body', 'query', 'params', 'headers']);

function wrapInputSchema(inputSchema: unknown): unknown {
    if (
        !inputSchema ||
        typeof inputSchema !== 'object' ||
        !('shape' in inputSchema) ||
        !inputSchema.shape ||
        typeof inputSchema.shape !== 'object'
    ) {
        return inputSchema;
    }

    return new Proxy(inputSchema, {
        get(target, prop) {
            if (
                typeof prop === 'string' &&
                INPUT_SLOTS.has(prop) &&
                'shape' in target &&
                target.shape &&
                typeof target.shape === 'object' &&
                prop in target.shape
            ) {
                return (target.shape as Record<string, unknown>)[prop];
            }
            const value: unknown = Reflect.get(target, prop, target);
            return value;
        },
        has(target, prop) {
            if (
                typeof prop === 'string' &&
                INPUT_SLOTS.has(prop) &&
                'shape' in target &&
                target.shape &&
                typeof target.shape === 'object' &&
                prop in target.shape
            ) {
                return true;
            }
            return Reflect.has(target, prop);
        },
    });
}

export function toQueryKeyOpts(input: unknown): QueryKeyOpts {
    return input !== undefined ? { input } : undefined;
}

export function getProcedureInfo(
    contractChild: ProcedureContract<AnySchema, AnySchema, ErrorMap>,
) {
    const def = contractChild['~orpc'];
    const opType = getOperationMeta(contractChild);
    const rawInputSchema = def.inputSchemas?.[0];
    return {
        opType,
        inputSchema: wrapInputSchema(rawInputSchema),
        hasInput: rawInputSchema !== undefined,
    };
}

export function unpackQueryArgs(hasInput: boolean, args: unknown[]) {
    return hasInput
        ? {
              input: args[0],
              opts: args[1] as Record<string, unknown> | undefined,
          }
        : {
              input: undefined,
              opts: args[0] as Record<string, unknown> | undefined,
          };
}

export function getQueryUtils(client: unknown): Record<string, unknown> {
    return createTanstackQueryUtils(
        client as Parameters<typeof createTanstackQueryUtils>[0],
    ) as unknown as Record<string, unknown>;
}
