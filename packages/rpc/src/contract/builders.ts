import { defineMeta, oc } from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import z from 'zod';

import type {
    AnySchema,
    ContractBuilder,
    ContractBuilderWithInput,
    ContractBuilderWithInputOutput,
    ContractBuilderWithOutput,
    ErrorMap,
    MergedErrorMap,
} from '@orpc/contract';

// ─── Operation Type Meta (runtime + compile-time brand) ──────────────────────

type OperationType = 'query' | 'mutation';

const [operationMeta, getOperationMeta] = defineMeta(
    'shipkit:op',
    (incoming: OperationType) => incoming,
);

export { getOperationMeta };

declare const opTypeBrand: unique symbol;

export type WithOpType<T, TOp extends OperationType> = T & {
    readonly [opTypeBrand]?: TOp;
};

export type OpTypeOf<T> = T extends { readonly [opTypeBrand]?: infer K }
    ? K
    : never;

// ─── Base Builder ────────────────────────────────────────────────────────────

const baseErrors = { INTERNAL_SERVER_ERROR: {} };

const base = oc
    .meta(openapi({ inputStructure: 'detailed', outputStructure: 'detailed' }))
    .errors(baseErrors);

// ─── Error Maps ──────────────────────────────────────────────────────────────

const badRequestError = {
    BAD_REQUEST: {
        data: z
            .object({
                formErrors: z.array(z.string()).optional(),
                fieldErrors: z
                    .record(z.string(), z.array(z.string()).optional())
                    .optional(),
            })
            .optional(),
    },
} as const;

type RestrictedErrorMap = Omit<
    ErrorMap,
    'BAD_REQUEST' | 'INTERNAL_SERVER_ERROR'
> & {
    BAD_REQUEST?: never;
    INTERNAL_SERVER_ERROR?: never;
};

type BaseErrorMap = MergedErrorMap<Record<never, never>, typeof baseErrors>;

// ─── Response Codes & Input Shape ────────────────────────────────────────────

const RESPONSE_STATUS = {
    OK: 200,
    CREATED: 201,
    ACCEPTED: 202,
    NO_CONTENT: 204,
    MOVED_PERMANENTLY: 301,
    FOUND: 302,
    TEMPORARY_REDIRECT: 307,
    PERMANENT_REDIRECT: 308,
} as const;

type ResponseCode = keyof typeof RESPONSE_STATUS;
type ResponseMap = Partial<Record<ResponseCode, z.ZodType>>;

type ValidInputShape = {
    body?: z.ZodObject<z.ZodRawShape>;
    query?: z.ZodObject<z.ZodRawShape>;
    params?: z.ZodObject<z.ZodRawShape>;
    headers?: z.ZodObject<z.ZodRawShape>;
};

type RedirectCode =
    'MOVED_PERMANENTLY' | 'FOUND' | 'TEMPORARY_REDIRECT' | 'PERMANENT_REDIRECT';

type SingleResponseSchema<C extends ResponseCode, S> = S extends z.ZodType
    ? z.ZodObject<{
          status: z.ZodLiteral<(typeof RESPONSE_STATUS)[C]>;
          body: S;
      }>
    : C extends RedirectCode
      ? z.ZodObject<{
            status: z.ZodLiteral<(typeof RESPONSE_STATUS)[C]>;
            headers: z.ZodObject<{ location: z.ZodString }>;
        }>
      : z.ZodObject<{ status: z.ZodLiteral<(typeof RESPONSE_STATUS)[C]> }>;

type ConvertResponseMapToOutputSchema<M extends ResponseMap> = {
    [K in keyof M & ResponseCode]: SingleResponseSchema<K, M[K]>;
}[keyof M & ResponseCode];

// ─── Builder Type Overrides ──────────────────────────────────────────────────

type MyContractBuilderWithInputOutput<
    TInputSchema extends AnySchema,
    TOutputSchema extends AnySchema,
    TErrorMap extends ErrorMap,
    TOp extends OperationType,
> = WithOpType<
    Omit<
        ContractBuilderWithInputOutput<TInputSchema, TOutputSchema, TErrorMap>,
        'errors'
    > & {
        errors<U extends RestrictedErrorMap>(
            errors: U,
        ): MyContractBuilderWithInputOutput<
            TInputSchema,
            TOutputSchema,
            MergedErrorMap<TErrorMap, U>,
            TOp
        >;
    },
    TOp
>;

type MyContractBuilderWithOutput<
    TOutputSchema extends AnySchema,
    TErrorMap extends ErrorMap,
    TOp extends OperationType,
> = WithOpType<
    Omit<
        ContractBuilderWithOutput<TOutputSchema, TErrorMap>,
        'input' | 'errors'
    > & {
        input<U extends ValidInputShape>(
            shape: U,
        ): MyContractBuilderWithInputOutput<
            z.ZodObject<U>,
            TOutputSchema,
            MergedErrorMap<TErrorMap, typeof badRequestError>,
            TOp
        >;
        errors<U extends RestrictedErrorMap>(
            errors: U,
        ): MyContractBuilderWithOutput<
            TOutputSchema,
            MergedErrorMap<TErrorMap, U>,
            TOp
        >;
    },
    TOp
>;

type MyContractBuilderWithInput<
    TInputSchema extends AnySchema,
    TErrorMap extends ErrorMap,
    TOp extends OperationType,
> = WithOpType<
    Omit<
        ContractBuilderWithInput<TInputSchema, TErrorMap>,
        'errors' | 'output'
    > & {
        errors<U extends RestrictedErrorMap>(
            errors: U,
        ): MyContractBuilderWithInput<
            TInputSchema,
            MergedErrorMap<TErrorMap, U>,
            TOp
        >;
        responses<U extends ResponseMap>(
            responses: U,
        ): MyContractBuilderWithInputOutput<
            TInputSchema,
            ConvertResponseMapToOutputSchema<U>,
            TErrorMap,
            TOp
        >;
    },
    TOp
>;

type MyContractBuilder<
    TErrorMap extends ErrorMap,
    TOp extends OperationType,
> = WithOpType<
    Omit<ContractBuilder<TErrorMap>, 'input' | 'errors' | 'output'> & {
        input<U extends ValidInputShape>(
            shape: U,
        ): MyContractBuilderWithInput<
            z.ZodObject<U>,
            MergedErrorMap<TErrorMap, typeof badRequestError>,
            TOp
        >;
        errors<U extends RestrictedErrorMap>(
            errors: U,
        ): MyContractBuilder<MergedErrorMap<TErrorMap, U>, TOp>;
        responses<U extends ResponseMap>(
            responses: U,
        ): MyContractBuilderWithOutput<
            ConvertResponseMapToOutputSchema<U>,
            TErrorMap,
            TOp
        >;
    },
    TOp
>;

// ─── Structural Interfaces for Proxy ─────────────────────────────────────────

type BuilderWithInputMethod = {
    input: (schema: AnySchema) => ContractBuilderWithInput<AnySchema, ErrorMap>;
};
type BuilderWithOutputMethod = {
    output: (
        schema: AnySchema,
    ) => ContractBuilderWithInputOutput<AnySchema, AnySchema, ErrorMap>;
};
type BuilderWithErrorsMethod = {
    errors: (
        errs: Record<string, unknown>,
    ) => ContractBuilderWithInput<AnySchema, ErrorMap>;
};
type BuilderWithMetaMethod = {
    meta: (...plugins: unknown[]) => object;
};

// ─── Proxy Handlers ──────────────────────────────────────────────────────────

function handleInput(target: object, shape: ValidInputShape): object {
    const schema = z.object(shape as z.ZodRawShape);
    const withInput = (target as BuilderWithInputMethod).input(schema);
    return createProxy(withInput.errors(badRequestError), true);
}

function handleResponses(
    target: object,
    responses: Record<string, z.ZodType | undefined>,
    isAfterInput: boolean,
): object {
    const entries = Object.entries(responses) as [
        ResponseCode,
        z.ZodType | undefined,
    ][];

    if (entries.length === 0) {
        throw new Error(
            '[rpc] .responses() must declare at least one response status',
        );
    }

    const schemas = entries.map(([code, bodySchema]) => {
        const status = RESPONSE_STATUS[code];
        const isRedirect = status >= 300 && status < 400;
        const shape = bodySchema
            ? { status: z.literal(status), body: bodySchema }
            : isRedirect
              ? {
                    status: z.literal(status),
                    headers: z.strictObject({ location: z.string() }),
                }
              : { status: z.literal(status) };
        return z.strictObject(shape);
    });

    const outputSchema: z.ZodType = z.discriminatedUnion(
        'status',
        schemas as unknown as Parameters<typeof z.discriminatedUnion>[1],
    );

    let builder = target;
    const firstCode = entries[0]?.[0];
    if (firstCode) {
        builder = (builder as BuilderWithMetaMethod).meta(
            openapi({
                successStatus: RESPONSE_STATUS[firstCode],
            }),
        );
    }

    return createProxy(
        (builder as BuilderWithOutputMethod).output(outputSchema),
        isAfterInput,
    );
}

function handleErrors(
    target: object,
    errs: Record<string, unknown>,
    isAfterInput: boolean,
): object {
    const { BAD_REQUEST: _, INTERNAL_SERVER_ERROR: __, ...safeErrs } = errs;
    return createProxy(
        (target as BuilderWithErrorsMethod).errors(safeErrs),
        isAfterInput,
    );
}

function createProxy<T extends object>(builder: T, isAfterInput: boolean): T {
    return new Proxy(builder, {
        get(target, prop, receiver) {
            if (!isAfterInput && prop === 'input') {
                return (shape: ValidInputShape) => handleInput(target, shape);
            }
            if (prop === 'responses') {
                return (responses: Record<string, z.ZodType | undefined>) =>
                    handleResponses(target, responses, isAfterInput);
            }
            if (isAfterInput && prop === 'errors') {
                return (errs: Record<string, unknown>) =>
                    handleErrors(target, errs, isAfterInput);
            }

            const value: unknown = Reflect.get(target, prop, receiver);
            if (typeof value === 'function') {
                return (...args: unknown[]): unknown => {
                    const result: unknown = (
                        value as (...a: unknown[]) => unknown
                    ).apply(target, args);
                    if (
                        result !== null &&
                        typeof result === 'object' &&
                        ('errors' in result || 'meta' in result)
                    ) {
                        return createProxy(result as object, isAfterInput);
                    }
                    return result;
                };
            }
            return value;
        },
    });
}

// ─── Public Builder ──────────────────────────────────────────────────────────

export const route = {
    query: <TPath extends `/${string}`>(path: TPath) =>
        createProxy(
            base.meta(operationMeta('query'), openapi({ method: 'GET', path })),
            false,
        ) as unknown as MyContractBuilder<BaseErrorMap, 'query'>,

    mutation: <TPath extends `/${string}`>(
        path: TPath,
        method: 'POST' | 'PUT' | 'DELETE' | 'PATCH' = 'POST',
    ) =>
        createProxy(
            base.meta(operationMeta('mutation'), openapi({ method, path })),
            false,
        ) as unknown as MyContractBuilder<BaseErrorMap, 'mutation'>,
};
