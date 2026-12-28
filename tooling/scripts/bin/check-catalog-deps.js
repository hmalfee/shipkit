#!/usr/bin/env node
import { chalk, echo, fs, path, YAML } from 'zx';

import {
    getWorkspaceRoot,
    resolveWorkspacePackages,
} from '../lib/workspace.js';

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

const workspaceYamlPath = path.join(workspaceRoot, 'pnpm-workspace.yaml');
const workspaceConfig = YAML.parse(
    await fs.readFile(workspaceYamlPath, 'utf8'),
);
const catalog =
    workspaceConfig?.catalog && typeof workspaceConfig.catalog === 'object'
        ? workspaceConfig.catalog
        : {};

const rootPkg = await fs.readJson(path.join(workspaceRoot, 'package.json'));
const rootDeps = new Set();
for (const field of DEP_FIELDS) {
    const deps = rootPkg[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const name of Object.keys(deps)) {
        rootDeps.add(name);
    }
}

const catalogDeps = new Set(Object.keys(catalog));
const packages = await resolveWorkspacePackages(workspaceRoot);
const rootDepViolations = [];
const catalogViolations = [];
const catalogUsage = new Map([...catalogDeps].map((name) => [name, new Set()]));
const nonCatalogUsage = new Map();

for (const relDir of packages.values()) {
    const pkgPath = path.join(workspaceRoot, relDir, 'package.json');
    const pkg = await fs.readJson(pkgPath);
    const displayPath =
        relDir === '.' ? 'package.json' : `${relDir}/package.json`;

    for (const field of DEP_FIELDS) {
        const deps = pkg[field];
        if (!deps || typeof deps !== 'object') continue;

        for (const [name, spec] of Object.entries(deps)) {
            if (relDir !== '.' && rootDeps.has(name)) {
                rootDepViolations.push({ displayPath, field, name, spec });
                continue;
            }

            if (catalogDeps.has(name)) {
                catalogUsage.get(name).add(displayPath);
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

const duplicateDeps = [];
for (const [name, usages] of nonCatalogUsage) {
    const distinctPackages = new Set(usages.map((u) => u.displayPath));
    if (distinctPackages.size > 1) {
        duplicateDeps.push({ name, usages });
    }
}

const underusedCatalogDeps = [];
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
