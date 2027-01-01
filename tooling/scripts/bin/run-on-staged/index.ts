#!/usr/bin/env node
import { chalk, echo, fs, path } from 'zx';

import type { TaskConfig } from './match.ts';

import {
    findRepoRoot,
    hideUnstagedChanges,
    registerRestoreOnExit,
    restoreUnstagedChanges,
    verifyGitState,
} from './git.ts';
import {
    buildTaskMatchers,
    resolveWorkspacePackagesIfNeeded,
    taskMatchesStagedFiles,
} from './match.ts';
import { runTask } from './tasks.ts';

function loadConfig(repoRoot: string): unknown {
    const pkgPath = path.join(repoRoot, 'package.json');
    const pkg: unknown = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (
        pkg &&
        typeof pkg === 'object' &&
        'run-on-staged' in pkg &&
        pkg['run-on-staged']
    ) {
        return pkg['run-on-staged'];
    }

    const rcPath = path.join(repoRoot, '.run-on-staged.json');
    if (fs.existsSync(rcPath))
        return JSON.parse(fs.readFileSync(rcPath, 'utf8')) as unknown;

    echo(chalk.red('No run-on-staged config found.'));
    process.exit(1);
}

/**
 * Normalizes supported config shapes into one task shape.
 *  - array of strings: `["pnpm lint", "pnpm typecheck"]`
 *  - array of objects: `[{ command, name?, env?, match? }]`
 *  - mixed array of both
 */
function normalizeTasks(config: unknown): TaskConfig[] {
    if (!Array.isArray(config)) {
        echo(chalk.red('Invalid config: run-on-staged must be an array.'));
        process.exit(1);
    }
    return config.map((entry: unknown) => {
        if (typeof entry === 'string') {
            return { name: entry, command: entry, env: {}, match: null };
        }
        if (
            !entry ||
            typeof entry !== 'object' ||
            !('command' in entry) ||
            typeof entry.command !== 'string'
        ) {
            echo(
                chalk.red(
                    'Invalid config: each run-on-staged entry must be a string or an object with a string "command".',
                ),
            );
            process.exit(1);
        }
        const raw = entry as Record<string, unknown> & { command: string };
        const name = typeof raw.name === 'string' ? raw.name : raw.command;
        const env: Record<string, string> = {};
        if (raw.env !== undefined) {
            if (
                !raw.env ||
                typeof raw.env !== 'object' ||
                Array.isArray(raw.env)
            ) {
                echo(
                    chalk.red(
                        `Invalid config: "env" for task "${name}" must be an object.`,
                    ),
                );
                process.exit(1);
            }
            for (const [k, v] of Object.entries(raw.env)) {
                if (typeof v !== 'string') {
                    echo(
                        chalk.red(
                            `Invalid config: env "${k}" for task "${name}" must be a string.`,
                        ),
                    );
                    process.exit(1);
                }
                env[k] = v;
            }
        }
        let match: string[] | null = null;
        if (raw.match !== undefined) {
            if (
                !Array.isArray(raw.match) ||
                !raw.match.every(
                    (item): item is string => typeof item === 'string',
                )
            ) {
                echo(
                    chalk.red(
                        `Invalid config: "match" for task "${name}" must be an array of strings.`,
                    ),
                );
                process.exit(1);
            }
            match = raw.match.length ? raw.match : null;
        }
        return { name, command: raw.command, env, match };
    });
}

async function main() {
    const repoRoot = findRepoRoot();
    if (!repoRoot) {
        echo(chalk.red('Not a git repository.'));
        process.exit(1);
    }

    const stagedFiles = await verifyGitState(repoRoot);
    const config = loadConfig(repoRoot);
    const tasks = normalizeTasks(config);

    const workspacePackages = await resolveWorkspacePackagesIfNeeded(
        repoRoot,
        tasks,
    );
    const matchers = buildTaskMatchers(tasks, workspacePackages);
    const tasksToRun = matchers.filter((task) =>
        taskMatchesStagedFiles(task, stagedFiles),
    );

    if (tasksToRun.length === 0) {
        echo(chalk.yellow('No tasks match the staged changes — skipping.'));
        process.exit(0);
    }

    // Register signal handler first with empty state ref
    const stateRef = { hadChanges: false, restored: false };
    registerRestoreOnExit(stateRef);

    // Hide unstaged changes — mutates stateRef fields
    const state = await hideUnstagedChanges(repoRoot);
    Object.assign(stateRef, state);

    const skipped = matchers.filter((t) => !tasksToRun.includes(t));
    echo(
        chalk.blue(
            `\nRunning ${tasksToRun.length} task(s) on staged files` +
                (skipped.length ? ` (${skipped.length} skipped)` : '') +
                '...\n',
        ),
    );
    for (const task of skipped) {
        echo(chalk.dim(`⊘ ${task.name} (skipped)`));
    }

    let failed = false;
    for (const task of tasksToRun) {
        const ok = await runTask(
            task.name,
            task.command,
            task.env ?? {},
            repoRoot,
        );
        if (!ok) {
            failed = true;
            break;
        }
    }

    await restoreUnstagedChanges(stateRef);

    if (failed) process.exit(1);
    echo(chalk.green('\n✓ All tasks passed'));
}

void main();
