import { oc, ProcedureContract } from '@orpc/contract';
import { getOpenAPIMeta, openapi } from '@orpc/openapi';

import type {
    AnyProcedureContract,
    AugmentedRouterContract,
    RouterContract,
} from '@orpc/contract';
import type { OpTypeOf, WithOpType } from './builders';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

declare const rawContract: unique symbol;

type PublicProcedure<TProc extends AnyProcedureContract> = Omit<
    TProc,
    '~orpc'
> & {
    readonly path: `/${string}`;
    readonly method: HttpMethod;
    readonly [rawContract]?: TProc;
};

export type AnyPublicContract =
    | {
          readonly path: `/${string}`;
          readonly method: HttpMethod;
          readonly [rawContract]?: AnyProcedureContract;
      }
    | { [k: string]: AnyPublicContract };

export type UnwrapContract<T> = typeof rawContract extends keyof T
    ? Exclude<T[typeof rawContract], undefined> extends infer R extends
          AnyProcedureContract
        ? R
        : never
    : T extends AnyProcedureContract
      ? T
      : { [K in keyof T]: UnwrapContract<T[K]> };

type HideInternal<TOrig, TAugmented> = TOrig extends AnyProcedureContract
    ? TAugmented extends AnyProcedureContract
        ? OpTypeOf<TOrig> extends infer K extends 'query' | 'mutation'
            ? WithOpType<PublicProcedure<TAugmented>, K>
            : PublicProcedure<TAugmented>
        : TAugmented
    : {
          [P in keyof TOrig & keyof TAugmented]: HideInternal<
              TOrig[P],
              TAugmented[P]
          >;
      };

function normalizePath(path: string): `/${string}` {
    const collapsed = path.replace(/\/{2,}/g, '/');
    return (
        collapsed.length > 1 ? collapsed.replace(/\/$/, '') : collapsed
    ) as `/${string}`;
}

function attachRouteProps(
    proc: AnyProcedureContract,
    path: `/${string}`,
    method: HttpMethod,
): AnyProcedureContract {
    return Object.defineProperties(proc, {
        path: { value: path, enumerable: true },
        method: { value: method, enumerable: true },
    });
}

function normalizeRouter<T extends RouterContract>(router: T): T {
    if (router instanceof ProcedureContract) {
        const def = router['~orpc'];
        const meta = getOpenAPIMeta(router);
        const path = meta?.path;
        if (typeof path !== 'string') return router;
        const next = normalizePath(`${meta?.prefix ?? ''}${path}`);
        const method = (meta?.method ?? 'POST') as HttpMethod;
        const normalized =
            next === path && meta?.prefix === undefined
                ? router
                : new ProcedureContract({
                      ...def,
                      meta: {
                          ...def.meta,
                          '~openapi': {
                              ...meta,
                              path: next,
                              prefix: undefined,
                          },
                      },
                      metaPlugins: [
                          ...(def.metaPlugins ?? []),
                          openapi({ path: next, prefix: undefined }),
                      ],
                  });
        return attachRouteProps(normalized, next, method) as unknown as T;
    }
    return Object.fromEntries(
        Object.entries(router).map(([k, child]) => [k, normalizeRouter(child)]),
    ) as T;
}

type RouteInfo = { trail: string; method: string; path: string };

function collectRoutes(
    router: RouterContract,
    trail: string[] = [],
): RouteInfo[] {
    if (router instanceof ProcedureContract) {
        const meta = getOpenAPIMeta(router);
        return meta?.path
            ? [
                  {
                      trail: trail.join('.'),
                      method: meta.method ?? 'POST',
                      path: meta.path,
                  },
              ]
            : [];
    }
    return Object.entries(router).flatMap(([k, child]) =>
        collectRoutes(child, [...trail, k]),
    );
}

function assertNoDuplicateRoutes(router: RouterContract): void {
    const seen = new Map<string, string>();
    for (const r of collectRoutes(router)) {
        const key = `${r.method} ${r.path}`;
        const prev = seen.get(key);
        if (prev) {
            throw new Error(
                `[rpc] Duplicate route "${key}" (${prev} and ${r.trail})`,
            );
        }
        seen.set(key, r.trail);
    }
}

/** Preserves each leaf's `opTypeBrand` across `augmentRouterContract`. */
type ReapplyOpTypes<TOrig, TAugmented> = TOrig extends AnyProcedureContract
    ? OpTypeOf<TOrig> extends infer K extends 'query' | 'mutation'
        ? WithOpType<TAugmented, K>
        : TAugmented
    : {
          [P in keyof TOrig & keyof TAugmented]: ReapplyOpTypes<
              TOrig[P],
              TAugmented[P]
          >;
      };

export function group<T extends RouterContract>(
    prefix: `/${string}`,
    routes: T,
): ReapplyOpTypes<T, AugmentedRouterContract<T, Record<never, never>>> {
    return oc
        .meta(openapi({ prefix }))
        .router(routes) as unknown as ReapplyOpTypes<
        T,
        AugmentedRouterContract<T, Record<never, never>>
    >;
}

export function defineContract<T extends RouterContract>(
    routes: T,
): HideInternal<T, AugmentedRouterContract<T, Record<never, never>>> {
    const contract = normalizeRouter(oc.router(routes));
    assertNoDuplicateRoutes(contract);
    return contract as unknown as HideInternal<
        T,
        AugmentedRouterContract<T, Record<never, never>>
    >;
}
