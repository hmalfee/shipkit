import micromatch from 'micromatch';

import { resolveWorkspacePackages } from '../../lib/workspace.ts';

const GLOB_CHAR_RE = /[*?{}[\]!()]/;

/**
 * Turns a single `match` entry into one or more micromatch globs, relative
 * to the repo root.
 *  - workspace package name  "@shipkit/scripts" -> "tooling/scripts/**"
 *  - literal file/folder     "apps/web/src"      -> "apps/web/src", "apps/web/src/**"
 *  - glob pattern            "packages/*\/**\/*.ts" -> left untouched
 */
export interface TaskConfig {
    name: string;
    command: string;
    env: Record<string, string>;
    match: string[] | null;
}

export interface TaskWithPatterns extends TaskConfig {
    patterns: string[] | null;
}

function resolveToken(
    token: string,
    workspacePackages: Map<string, string>,
): string[] {
    const known = workspacePackages.get(token);
    if (known) return [known, `${known}/**`];

    if (GLOB_CHAR_RE.test(token)) return [token];

    const normalized = token.replace(/\/+$/, '');
    return [normalized, `${normalized}/**`];
}

/**
 * Attaches a `patterns` array to every task (null = "no filter, always run").
 */
export function buildTaskMatchers(
    tasks: TaskConfig[],
    workspacePackages: Map<string, string>,
): TaskWithPatterns[] {
    return tasks.map((task) => {
        if (!task.match?.length) return { ...task, patterns: null };
        const patterns = task.match.flatMap((token) =>
            resolveToken(token, workspacePackages),
        );
        return { ...task, patterns };
    });
}

export function taskMatchesStagedFiles(
    task: TaskWithPatterns,
    stagedFiles: string[],
): boolean {
    if (!task.patterns) return true;
    return micromatch(stagedFiles, task.patterns, { dot: true }).length > 0;
}

/** Only pay the cost of scanning the workspace if some task actually needs it. */
export async function resolveWorkspacePackagesIfNeeded(
    repoRoot: string,
    tasks: TaskConfig[],
): Promise<Map<string, string>> {
    const needsResolution = tasks.some((t) => t.match?.length);
    return needsResolution ? resolveWorkspacePackages(repoRoot) : new Map();
}
