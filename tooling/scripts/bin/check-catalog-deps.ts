#!/usr/bin/env node
import { chalk, echo, fs, path, YAML } from 'zx';

import {
    getWorkspaceRoot,
    resolveWorkspacePackages,
} from '../lib/workspace.ts';

const DEP_FIELDS = [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
];

let workspaceRoot;
try {
    workspaceRoot = await getWorkspaceRoot();
} catch {
    echo(
        chalk.red(
            'Error: Could not find workspace root (is this being run inside a pnpm workspace?)',
        ),
    );
    process.exit(1);
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object'
        ? (value as Record<string, unknown>)
        : null;

const workspaceYamlPath = path.join(workspaceRoot, 'pnpm-workspace.yaml');
const workspaceConfig = asRecord(
    YAML.parse(await fs.readFile(workspaceYamlPath, 'utf8')),
);
const catalog = asRecord(workspaceConfig?.catalog) ?? {};

const rootPkg: unknown = await fs.readJson(
    path.join(workspaceRoot, 'package.json'),
);
const rootPkgRecord = asRecord(rootPkg);
const rootDeps = new Set<string>();
for (const field of DEP_FIELDS) {
    const deps = asRecord(rootPkgRecord?.[field]);
    if (!deps) continue;
    for (const name of Object.keys(deps)) {
        rootDeps.add(name);
    }
}

const catalogDeps = new Set(Object.keys(catalog));
const packages = await resolveWorkspacePackages(workspaceRoot);
const rootDepViolations: Array<{
    displayPath: string;
    field: string;
    name: string;
    spec: unknown;
}> = [];
const catalogViolations: Array<{
    displayPath: string;
    field: string;
    name: string;
    spec: unknown;
}> = [];
const catalogUsage = new Map<string, Set<string>>(
    [...catalogDeps].map((name) => [name, new Set()]),
);
const nonCatalogUsage = new Map<
    string,
    Array<{ displayPath: string; field: string; spec: unknown }>
>();

for (const relDir of packages.values()) {
    const pkgPath = path.join(workspaceRoot, relDir, 'package.json');
    const pkg = asRecord(await fs.readJson(pkgPath));
    const displayPath =
        relDir === '.' ? 'package.json' : `${relDir}/package.json`;

    for (const field of DEP_FIELDS) {
        const deps = asRecord(pkg?.[field]);
        if (!deps) continue;

        for (const [name, spec] of Object.entries(deps)) {
            if (relDir !== '.' && rootDeps.has(name)) {
                rootDepViolations.push({ displayPath, field, name, spec });
                continue;
            }

            if (catalogDeps.has(name)) {
                catalogUsage.get(name)?.add(displayPath);
                if (spec !== 'catalog:') {
                    catalogViolations.push({
                        displayPath,
                        field,
                        name,
                        spec,
                    });
                }
                continue;
            }

            if (typeof spec === 'string' && spec.startsWith('workspace:')) {
                continue;
            }

            const usages = nonCatalogUsage.get(name) ?? [];
            usages.push({ displayPath, field, spec });
            nonCatalogUsage.set(name, usages);
        }
    }
}

const duplicateDeps: Array<{
    name: string;
    usages: Array<{ displayPath: string; field: string; spec: unknown }>;
}> = [];
for (const [name, usages] of nonCatalogUsage) {
    const distinctPackages = new Set(usages.map((u) => u.displayPath));
    if (distinctPackages.size > 1) {
        duplicateDeps.push({ name, usages });
    }
}

const underusedCatalogDeps: Array<{ name: string; usedBy: string[] }> = [];
for (const [name, usedBy] of catalogUsage) {
    if (usedBy.size < 2) {
        underusedCatalogDeps.push({ name, usedBy: [...usedBy] });
    }
}

let hasErrors = false;

if (rootDepViolations.length > 0) {
    hasErrors = true;
    echo(
        chalk.red(
            `Found ${rootDepViolations.length} root dependency duplicate(s) — already declared in root package.json:`,
        ),
    );
    for (const { displayPath, field, name, spec } of rootDepViolations) {
        echo(
            `  ${chalk.bold(displayPath)} → ${field} → ${chalk.cyan(name)} (${chalk.yellow(JSON.stringify(spec))})`,
        );
    }
}

if (catalogViolations.length > 0) {
    hasErrors = true;
    echo(
        chalk.red(
            `Found ${catalogViolations.length} catalog violation(s) — use "catalog:" for packages listed in pnpm-workspace.yaml:`,
        ),
    );
    for (const { displayPath, field, name, spec } of catalogViolations) {
        echo(
            `  ${chalk.bold(displayPath)} → ${field} → ${chalk.cyan(name)}: found ${chalk.yellow(JSON.stringify(spec))}, expected ${chalk.green('"catalog:"')}`,
        );
    }
}

if (duplicateDeps.length > 0) {
    hasErrors = true;
    echo(
        chalk.red(
            `Found ${duplicateDeps.length} duplicate non-catalog dependenc${duplicateDeps.length === 1 ? 'y' : 'ies'} — move to pnpm-workspace.yaml catalog:`,
        ),
    );
    for (const { name, usages } of duplicateDeps) {
        echo(`  ${chalk.cyan(name)}:`);
        for (const { displayPath, field, spec } of usages) {
            echo(
                `    ${chalk.bold(displayPath)} → ${field} (${chalk.yellow(JSON.stringify(spec))})`,
            );
        }
    }
}

if (underusedCatalogDeps.length > 0) {
    hasErrors = true;
    echo(
        chalk.red(
            `Found ${underusedCatalogDeps.length} unused or single-use catalog entr${underusedCatalogDeps.length === 1 ? 'y' : 'ies'} — remove from pnpm-workspace.yaml catalog:`,
        ),
    );
    for (const { name, usedBy } of underusedCatalogDeps) {
        const usage =
            usedBy.length === 0
                ? 'unused'
                : `only used in ${chalk.bold(usedBy[0])}`;
        echo(`  ${chalk.cyan(name)} (${usage})`);
    }
}

if (hasErrors) {
    process.exit(1);
}

echo(chalk.green('✓ Catalog dependencies are valid.'));
