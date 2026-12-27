type AstNode = {
    type: string;
    parent?: AstNode | null;
    [key: string]: unknown;
};

type IdentifierNode = AstNode & { type: 'Identifier'; name: string };
type MemberExpressionNode = AstNode & {
    type: 'MemberExpression';
    object: AstNode;
    property: AstNode;
    computed: boolean;
};
type CallExpressionNode = AstNode & {
    type: 'CallExpression';
    callee: AstNode;
};
type ThrowStatementNode = AstNode & {
    type: 'ThrowStatement';
    argument: AstNode;
};
type PropertyNode = AstNode & {
    type: 'Property';
    key: AstNode;
    value: AstNode;
    computed: boolean;
};
type ObjectPatternNode = AstNode & {
    type: 'ObjectPattern';
    properties: AstNode[];
};
type FunctionNode = AstNode & { params: AstNode[] };
type CatchClauseNode = AstNode & { param?: AstNode | null };

type RuleContext = {
    options: [NoDirectThrowOptions?];
    report: (descriptor: {
        node: AstNode;
        messageId: string;
        data?: Record<string, string>;
    }) => void;
};

export type NoDirectThrowOptions = {
    errorParam?: string;
    allowRethrow?: boolean;
};

interface FnScope {
    errorAliases: Set<string>;
    ctxAliases: Set<string>;
}

function collectScopeAliases(fn: FunctionNode, errorParam: string): FnScope {
    const errorAliases = new Set<string>();
    const ctxAliases = new Set<string>();
    const first = fn.params[0];
    if (!first) return { errorAliases, ctxAliases };

    if (first.type === 'Identifier') {
        ctxAliases.add((first as IdentifierNode).name);
    } else if (first.type === 'ObjectPattern') {
        for (const prop of (first as ObjectPatternNode).properties) {
            if (prop.type !== 'Property') continue;
            const p = prop as PropertyNode;
            if (p.computed || p.key.type !== 'Identifier') continue;
            if ((p.key as IdentifierNode).name !== errorParam) continue;
            const value =
                p.value.type === 'AssignmentPattern'
                    ? (p.value as AstNode & { left: AstNode }).left
                    : p.value;
            if (value.type === 'Identifier') {
                errorAliases.add((value as IdentifierNode).name);
            }
        }
    }
    return { errorAliases, ctxAliases };
}

function isAllowedErrorThrow(
    arg: AstNode,
    scopes: FnScope[],
    errorParam: string,
): 'ok' | 'unbound' | 'invalid' {
    if (arg.type !== 'CallExpression') return 'invalid';
    const callee = (arg as CallExpressionNode).callee;
    if (callee.type !== 'MemberExpression') return 'invalid';
    const member = callee as MemberExpressionNode;
    if (member.computed || member.property.type !== 'Identifier') {
        return 'invalid';
    }

    // `throw errors.NOT_FOUND(...)` or aliased `throw e.NOT_FOUND(...)`
    if (member.object.type === 'Identifier') {
        const objName = (member.object as IdentifierNode).name;
        for (let i = scopes.length - 1; i >= 0; i--) {
            if (scopes[i]!.errorAliases.has(objName)) return 'ok';
        }
        return objName === errorParam ? 'unbound' : 'invalid';
    }

    // `throw opts.errors.NOT_FOUND(...)`
    if (member.object.type === 'MemberExpression') {
        const inner = member.object as MemberExpressionNode;
        if (
            !inner.computed &&
            inner.object.type === 'Identifier' &&
            inner.property.type === 'Identifier' &&
            (inner.property as IdentifierNode).name === errorParam
        ) {
            const ctxName = (inner.object as IdentifierNode).name;
            for (let i = scopes.length - 1; i >= 0; i--) {
                if (scopes[i]!.ctxAliases.has(ctxName)) return 'ok';
            }
        }
    }

    return 'invalid';
}

const noDirectThrowRule = {
    meta: {
        type: 'problem',
        docs: {
            description:
                'Disallow throwing errors directly in RPC router files; use the handler `errors` object instead.',
        },
        schema: [
            {
                type: 'object',
                properties: {
                    errorParam: { type: 'string', minLength: 1 },
                    allowRethrow: { type: 'boolean' },
                },
                additionalProperties: false,
            },
        ],
        messages: {
            directThrow:
                "Do not throw errors directly. Use the '{{errorParam}}' object from the handler context ({ context, input, {{errorParam}} }) instead.",
            unboundErrorThrow:
                "Cannot throw '{{name}}.*()' because '{{errorParam}}' is not destructured in any enclosing handler parameter.",
        },
    },
    create(context: RuleContext) {
        const errorParam = context.options[0]?.errorParam ?? 'errors';
        const allowRethrow = context.options[0]?.allowRethrow ?? false;
        const fnScopes: FnScope[] = [];
        const catchParams: (string | null)[] = [];

        const pushFn = (node: FunctionNode) =>
            fnScopes.push(collectScopeAliases(node, errorParam));
        const popFn = () => {
            fnScopes.pop();
        };

        return {
            FunctionDeclaration: pushFn,
            'FunctionDeclaration:exit': popFn,
            FunctionExpression: pushFn,
            'FunctionExpression:exit': popFn,
            ArrowFunctionExpression: pushFn,
            'ArrowFunctionExpression:exit': popFn,

            CatchClause(node: CatchClauseNode) {
                catchParams.push(
                    node.param?.type === 'Identifier'
                        ? (node.param as IdentifierNode).name
                        : null,
                );
            },
            'CatchClause:exit'() {
                catchParams.pop();
            },

            ThrowStatement(node: ThrowStatementNode) {
                if (
                    allowRethrow &&
                    node.argument.type === 'Identifier' &&
                    catchParams.includes((node.argument as IdentifierNode).name)
                ) {
                    return;
                }

                const status = isAllowedErrorThrow(
                    node.argument,
                    fnScopes,
                    errorParam,
                );
                if (status === 'ok') return;

                context.report({
                    node,
                    messageId:
                        status === 'unbound'
                            ? 'unboundErrorThrow'
                            : 'directThrow',
                    data: { name: errorParam, errorParam },
                });
            },
        };
    },
};

export default {
    meta: { name: '@shipkit/rpc' },
    rules: {
        'no-direct-throw': noDirectThrowRule,
    },
};
