/**
 * ESLint-compatible plugin preventing direct Drizzle access to auth tables
 * (`users`, `accounts`) outside `@shipkit/auth`.
 *
 * Works in both `oxlint` (`jsPlugins`) and ESLint v9 flat config.
 * Note: requires Node 24+ (native `.ts` stripping) or a TS loader to import directly.
 *
 * @example ESLint v9 flat config (`eslint.config.js`)
 * ```js
 * import shipkitAuth from '@shipkit/auth/eslint';
 *
 * export default [
 *     {
 *         files: ['src/**\/*.ts'],
 *         plugins: { 'shipkit-auth': shipkitAuth },
 *         rules: {
 *             'shipkit-auth/no-direct-auth-tables': [
 *                 'error',
 *                 {
 *                     sources: ['@shipkit/db/pg/schema/auth'],
 *                     // optional, defaults to ['users', 'accounts']
 *                     tables: ['users', 'accounts'],
 *                 },
 *             ],
 *         },
 *     },
 * ];
 * ```
 *
 * Blocked:
 * - Runtime usage of imported `users`/`accounts` (e.g. `db.select().from(users)`),
 *   including aliases, namespace member access (`s.users`), and passing them to helpers.
 * - Non-type re-exports (`export { users } from '...'`, `export * from '...'`).
 *
 * Allowed:
 * - `import type`, `typeof`, and type-only re-exports.
 * - Drizzle FK references: `.references(() => users.id)`.
 * - Wiring into `createAuth({ storage: { tables: { users, accounts } } })`.
 */
type AstNode = {
    type: string;
    parent?: AstNode | null;
    [key: string]: unknown;
};

type IdentifierNode = AstNode & {
    type: 'Identifier';
    name: string;
};

type LiteralNode = AstNode & {
    type: 'Literal';
    value: unknown;
};

type MemberExpressionNode = AstNode & {
    type: 'MemberExpression';
    object: AstNode;
    property: AstNode;
    computed: boolean;
};

type PropertyNode = AstNode & {
    type: 'Property';
    key: AstNode;
    value: AstNode;
    computed: boolean;
    shorthand: boolean;
};

type CallExpressionNode = AstNode & {
    type: 'CallExpression';
    callee: AstNode;
    arguments: AstNode[];
};

type ArrowFunctionNode = AstNode & {
    type: 'ArrowFunctionExpression';
    body: AstNode;
};

type ImportSpecifierNode = AstNode & {
    type: 'ImportSpecifier';
    imported: IdentifierNode | LiteralNode;
    local: IdentifierNode;
    importKind?: string;
};

type ImportNamespaceSpecifierNode = AstNode & {
    type: 'ImportNamespaceSpecifier';
    local: IdentifierNode;
};

type ImportDeclarationNode = AstNode & {
    type: 'ImportDeclaration';
    source: LiteralNode;
    specifiers: AstNode[];
    importKind?: string;
};

type ExportSpecifierNode = AstNode & {
    type: 'ExportSpecifier';
    local: IdentifierNode | LiteralNode;
    exported: IdentifierNode | LiteralNode;
    exportKind?: string;
};

type ExportNamedDeclarationNode = AstNode & {
    type: 'ExportNamedDeclaration';
    source?: LiteralNode | null;
    specifiers: ExportSpecifierNode[];
    exportKind?: string;
};

type ExportAllDeclarationNode = AstNode & {
    type: 'ExportAllDeclaration';
    source: LiteralNode;
    exportKind?: string;
};

type ScopeReference = {
    identifier: IdentifierNode;
    isValueReference?: boolean;
};

type ScopeVariable = {
    name: string;
    defs: Array<{ type: string; node: AstNode; parent?: AstNode | null }>;
    references: ScopeReference[];
};

type Scope = {
    variables: ScopeVariable[];
    childScopes: Scope[];
};

type RuleContext = {
    options: [NoDirectAuthTablesOptions?];
    sourceCode: {
        getScope?: (node: AstNode) => Scope;
    };
    report: (descriptor: {
        node: AstNode;
        messageId: string;
        data?: Record<string, string>;
    }) => void;
};

export type NoDirectAuthTablesOptions = {
    /** Module specifiers exporting the auth tables (e.g. ['@shipkit/db/pg/schema/auth']). */
    sources: string[];
    /** Table export names to guard. Defaults to ['users', 'accounts']. */
    tables?: string[];
};

const DEFAULT_TABLES = ['users', 'accounts'] as const;

function getStaticName(node: AstNode): string | null {
    if (node.type === 'Identifier') return (node as IdentifierNode).name;
    if (node.type === 'Literal') {
        const value = (node as LiteralNode).value;
        return typeof value === 'string' ? value : null;
    }
    return null;
}

function getPropertyKeyName(prop: PropertyNode): string | null {
    if (prop.computed) return null;
    return getStaticName(prop.key);
}

function isTypeQuery(node: AstNode): boolean {
    let cur: AstNode = node;
    while (cur.parent?.type === 'TSQualifiedName') {
        cur = cur.parent;
    }
    return cur.parent?.type === 'TSTypeQuery';
}

function isCalleeNamed(callee: AstNode, name: string): boolean {
    if (callee.type === 'Identifier') {
        return (callee as IdentifierNode).name === name;
    }
    if (callee.type === 'MemberExpression') {
        const member = callee as MemberExpressionNode;
        if (member.computed) return false;
        return getStaticName(member.property) === name;
    }
    return false;
}

/** Allows `() => users.id`, `() => { return users.id; }`, or `users.id` inside `.references(...)`. */
function isDrizzleForeignKeyRef(tableExpr: AstNode): boolean {
    const parent = tableExpr.parent;
    if (
        parent?.type !== 'MemberExpression' ||
        (parent as MemberExpressionNode).object !== tableExpr
    ) {
        return false;
    }

    let expr: AstNode = parent;
    let wrapper = expr.parent;

    if (
        wrapper?.type === 'ArrowFunctionExpression' &&
        (wrapper as ArrowFunctionNode).body === expr
    ) {
        expr = wrapper;
        wrapper = expr.parent;
    } else if (
        wrapper?.type === 'ReturnStatement' &&
        wrapper.parent?.type === 'BlockStatement' &&
        (wrapper.parent.parent?.type === 'ArrowFunctionExpression' ||
            wrapper.parent.parent?.type === 'FunctionExpression')
    ) {
        expr = wrapper.parent.parent;
        wrapper = expr.parent;
    }

    if (wrapper?.type !== 'CallExpression') return false;
    const call = wrapper as CallExpressionNode;
    return (
        call.arguments.includes(expr) &&
        isCalleeNamed(call.callee, 'references')
    );
}

/** Allows passing tables into `createAuth({ storage: { tables: { users, accounts } } })`. */
function isCreateAuthTablesWiring(tableExpr: AstNode): boolean {
    const prop = tableExpr.parent;
    if (prop?.type !== 'Property') return false;
    const tableProp = prop as PropertyNode;
    if (tableProp.value !== tableExpr) return false;

    const tablesObj = tableProp.parent;
    if (tablesObj?.type !== 'ObjectExpression') return false;

    const tablesPropNode = tablesObj.parent;
    if (tablesPropNode?.type !== 'Property') return false;
    if (getPropertyKeyName(tablesPropNode as PropertyNode) !== 'tables') {
        return false;
    }

    const storageObj = tablesPropNode.parent;
    if (storageObj?.type !== 'ObjectExpression') return false;

    const storagePropNode = storageObj.parent;
    if (storagePropNode?.type !== 'Property') return false;
    if (getPropertyKeyName(storagePropNode as PropertyNode) !== 'storage') {
        return false;
    }

    const ctxObj = storagePropNode.parent;
    if (ctxObj?.type !== 'ObjectExpression') return false;

    const call = ctxObj.parent;
    if (call?.type !== 'CallExpression') return false;
    const callExpr = call as CallExpressionNode;
    return (
        callExpr.arguments.includes(ctxObj) &&
        isCalleeNamed(callExpr.callee, 'createAuth')
    );
}

function isAllowedUsage(tableExpr: AstNode): boolean {
    return (
        isTypeQuery(tableExpr) ||
        isDrizzleForeignKeyRef(tableExpr) ||
        isCreateAuthTablesWiring(tableExpr)
    );
}

function findVariableByName(scope: Scope, name: string): ScopeVariable | null {
    const found = scope.variables.find((variable) => variable.name === name);
    if (found) return found;
    for (const child of scope.childScopes) {
        const nested = findVariableByName(child, name);
        if (nested) return nested;
    }
    return null;
}

const noDirectAuthTablesRule = {
    meta: {
        type: 'problem',
        docs: {
            description:
                'Disallow using auth tables directly with Drizzle outside @shipkit/auth.',
        },
        schema: [
            {
                type: 'object',
                properties: {
                    sources: {
                        type: 'array',
                        items: { type: 'string' },
                        minItems: 1,
                    },
                    tables: {
                        type: 'array',
                        items: { type: 'string' },
                        minItems: 1,
                    },
                },
                required: ['sources'],
                additionalProperties: false,
            },
        ],
        messages: {
            directAuthTable:
                "Do not use '{{table}}' directly with Drizzle. Use @shipkit/auth instead.",
            reExportAuthTable:
                "Do not re-export '{{table}}' from the auth schema outside @shipkit/auth.",
            reExportAllAuthSchema:
                'Do not re-export everything from the auth schema outside @shipkit/auth.',
        },
    },
    create(context: RuleContext) {
        const option = context.options[0];
        if (!option?.sources?.length) return {};

        const sources = new Set(option.sources);
        const tables = new Set(option.tables ?? DEFAULT_TABLES);
        const namedImports = new Map<
            string,
            { table: string; importNode: ImportDeclarationNode }
        >();
        const namespaceImports = new Map<string, ImportDeclarationNode>();

        function checkIdentifierUsage(
            id: IdentifierNode,
            table: string,
            reported: Set<AstNode>,
        ) {
            if (reported.has(id)) return;
            if (isAllowedUsage(id)) return;
            reported.add(id);
            context.report({
                node: id,
                messageId: 'directAuthTable',
                data: { table },
            });
        }

        function checkNamespaceUsage(
            id: IdentifierNode,
            reported: Set<AstNode>,
        ) {
            const parent = id.parent;
            if (
                parent?.type === 'MemberExpression' &&
                (parent as MemberExpressionNode).object === id
            ) {
                const member = parent as MemberExpressionNode;
                if (member.computed) return;
                const propName = getStaticName(member.property);
                if (!propName || !tables.has(propName)) return;
                if (reported.has(member)) return;
                if (isAllowedUsage(member)) return;
                reported.add(member);
                context.report({
                    node: member,
                    messageId: 'directAuthTable',
                    data: { table: propName },
                });
                return;
            }

            if (isTypeQuery(id) || reported.has(id)) return;
            // Flag passing the entire auth schema namespace as a value
            reported.add(id);
            context.report({
                node: id,
                messageId: 'directAuthTable',
                data: { table: id.name },
            });
        }

        return {
            ImportDeclaration(node: ImportDeclarationNode) {
                if (node.importKind === 'type') return;
                const source = node.source.value;
                if (typeof source !== 'string' || !sources.has(source)) return;

                for (const specifier of node.specifiers) {
                    if (specifier.type === 'ImportSpecifier') {
                        const spec = specifier as ImportSpecifierNode;
                        if (spec.importKind === 'type') continue;
                        const importedName = getStaticName(spec.imported);
                        if (!importedName || !tables.has(importedName)) {
                            continue;
                        }
                        namedImports.set(spec.local.name, {
                            table: importedName,
                            importNode: node,
                        });
                    } else if (specifier.type === 'ImportNamespaceSpecifier') {
                        const spec = specifier as ImportNamespaceSpecifierNode;
                        namespaceImports.set(spec.local.name, node);
                    }
                }
            },

            ExportNamedDeclaration(node: ExportNamedDeclarationNode) {
                if (node.exportKind === 'type') return;
                if (!node.source || typeof node.source.value !== 'string') {
                    return;
                }
                if (!sources.has(node.source.value)) return;

                for (const specifier of node.specifiers) {
                    if (specifier.exportKind === 'type') continue;
                    const localName = getStaticName(specifier.local);
                    if (!localName || !tables.has(localName)) continue;
                    context.report({
                        node: specifier,
                        messageId: 'reExportAuthTable',
                        data: { table: localName },
                    });
                }
            },

            ExportAllDeclaration(node: ExportAllDeclarationNode) {
                if (node.exportKind === 'type') return;
                if (typeof node.source.value !== 'string') return;
                if (!sources.has(node.source.value)) return;

                context.report({
                    node,
                    messageId: 'reExportAllAuthSchema',
                });
            },

            'Program:exit'(program: AstNode) {
                if (namedImports.size === 0 && namespaceImports.size === 0) {
                    return;
                }

                const getScope = context.sourceCode.getScope;
                if (!getScope) return;
                const scope = getScope.call(context.sourceCode, program);
                const reported = new Set<AstNode>();

                for (const [localName, info] of namedImports) {
                    const variable = findVariableByName(scope, localName);
                    if (!variable) continue;
                    const isSameImport = variable.defs.some(
                        (def) => def.parent === info.importNode,
                    );
                    if (!isSameImport) continue;

                    for (const ref of variable.references) {
                        if (ref.isValueReference === false) continue;
                        checkIdentifierUsage(
                            ref.identifier,
                            info.table,
                            reported,
                        );
                    }
                }

                for (const [localName, importNode] of namespaceImports) {
                    const variable = findVariableByName(scope, localName);
                    if (!variable) continue;
                    const isSameImport = variable.defs.some(
                        (def) => def.parent === importNode,
                    );
                    if (!isSameImport) continue;

                    for (const ref of variable.references) {
                        if (ref.isValueReference === false) continue;
                        checkNamespaceUsage(ref.identifier, reported);
                    }
                }
            },
        };
    },
};

const plugin = {
    meta: { name: '@shipkit/auth' },
    rules: {
        'no-direct-auth-tables': noDirectAuthTablesRule,
    },
};

export default plugin;
