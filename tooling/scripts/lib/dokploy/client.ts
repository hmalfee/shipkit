import type {
    RequestBodyJSON,
    SuccessResponseJSON,
} from 'openapi-typescript-helpers';
import type { paths } from './schema.js';

type IsRecordOfNever<T> = string extends keyof T
    ? [T[string]] extends [never]
        ? true
        : false
    : false;

/**
 * Dokploy's OpenAPI spec types many untyped 200 responses as
 * `Record<string, never>`. Treat only those as loosely typed so callers don't
 * hit `Property 'x' does not exist on type 'never'`, while preserving real
 * (even all-optional) response types.
 */
type DokployResponse<Op extends Record<string | number, unknown>> =
    IsRecordOfNever<SuccessResponseJSON<Op>> extends true
        ? unknown
        : SuccessResponseJSON<Op>;

/** Typed return for a POST operation: { body } -> response data */
type PostMethod<Op extends Record<string | number, unknown>> = (opts: {
    body: RequestBodyJSON<Op>;
}) => Promise<DokployResponse<Op>>;

/** Typed return for a GET operation: { query? } -> response data */
type GetMethod<Op extends Record<string | number, unknown>> = Op extends {
    parameters: { query?: infer Q };
}
    ? (opts?: { query?: Q }) => Promise<DokployResponse<Op>>
    : () => Promise<DokployResponse<Op>>;

/** Determine POST vs GET for a path item (unused methods are `?: never`) */
type DpMethod<PathItem extends Record<string | number, unknown>> =
    NonNullable<PathItem['post']> extends never
        ? GetMethod<
              PathItem['get'] extends Record<string | number, unknown>
                  ? PathItem['get']
                  : never
          >
        : PostMethod<
              PathItem['post'] extends Record<string | number, unknown>
                  ? PathItem['post']
                  : never
          >;

/**
 * For a given group string G, build the methods object by finding
 * all path keys matching `"/${G}.${method}"` and capitalizing the name.
 */
type DpGroup<G extends string> = {
    [
        K in keyof paths & `/${G}.${string}` as Capitalize<
            K extends `/${G}.${infer M}` ? M : never
        >
    ]: DpMethod<paths[K]>;
};

type ExtractGroups<K> = K extends `/${infer G}.${string}` ? G : never;

/** Groups are extracted from the first segment of each path key */
type Groups = ExtractGroups<keyof paths>;

/** The fully typed dp proxy */
export type DpClient = {
    [G in Groups]: DpGroup<G>;
};
