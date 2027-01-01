import { execFileSync, execSync } from 'node:child_process';

import { $, chalk, echo, fs, path } from 'zx';

const STASH_MSG = 'run-on-staged automatic backup';
const GIT = 'git -c submodule.recurse=false';

export interface GitState {
    hadChanges: boolean;
    restored: boolean;
    repoRoot?: string;
    hiddenIgnoreFiles?: string[];
}

function git(repoRoot: string) {
    return (pieces: TemplateStringsArray, ...values: unknown[]) => {
        const prefixed = Object.assign(
            [`${GIT} ${pieces[0]}`, ...pieces.slice(1)],
            {
                raw: [
                    `${GIT} ${pieces.raw?.[0] ?? pieces[0]}`,
                    ...(pieces.raw?.slice(1) ?? pieces.slice(1)),
                ],
            },
        );
        return $({ cwd: repoRoot })(prefixed, ...values);
    };
}

export function findRepoRoot() {
    try {
        return execSync('git rev-parse --show-toplevel', {
            encoding: 'utf8',
        }).trim();
    } catch {
        return null;
    }
}

export async function verifyGitState(repoRoot: string): Promise<string[]> {
    if (!fs.existsSync(path.join(repoRoot, '.git'))) {
        echo(chalk.red('Not a git repository.'));
        process.exit(1);
    }

    if (
        (await $({ cwd: repoRoot })`git rev-parse HEAD`.nothrow().quiet())
            .exitCode !== 0
    ) {
        echo(chalk.yellow('Initial commit — skipping tasks.'));
        process.exit(0);
    }

    const staged = (
        await $({ cwd: repoRoot })`git diff --cached --name-only`.quiet()
    ).stdout.trim();
    if (!staged) {
        echo(chalk.yellow('No staged changes — skipping.'));
        process.exit(0);
    }

    // Root-relative paths of every staged file (added/modified/deleted/
    // renamed). Files that were untracked before being `git add`ed show up
    // here too, since "staged" is what matters for this check.
    return staged.split('\n').filter(Boolean);
}

export async function hideUnstagedChanges(repoRoot: string): Promise<GitState> {
    const hasDiff =
        (await git(repoRoot)`diff --quiet`.nothrow().quiet()).exitCode !== 0;

    const untrackedOut = (
        await git(repoRoot)`ls-files --others --exclude-standard`.quiet()
    ).stdout.trim();
    const hasUntracked = untrackedOut.length > 0;

    if (!hasDiff && !hasUntracked) {
        return { hadChanges: false, restored: false };
    }

    // The stash below hides unstaged .gitignore edits too, which can make
    // ignored files (e.g. generated code) reappear as untracked for the tasks.
    // Remember them now so a failed run can explain it on restore.
    const unstagedOut = (await git(repoRoot)`diff --name-only`.quiet()).stdout;
    const hiddenIgnoreFiles = [
        ...new Set(
            [...unstagedOut.split('\n'), ...untrackedOut.split('\n')].filter(
                (file) => file === '.gitignore' || file.endsWith('/.gitignore'),
            ),
        ),
    ];

    const includeUntracked = hasUntracked ? ['--include-untracked'] : [];
    await git(
        repoRoot,
    )`stash push --keep-index ${includeUntracked} --message ${STASH_MSG}`
        .nothrow()
        .quiet();

    echo(
        chalk.dim(
            '(if process is killed: git reset --hard HEAD && git stash pop --index)\n',
        ),
    );

    return { hadChanges: true, restored: false, repoRoot, hiddenIgnoreFiles };
}

export async function restoreUnstagedChanges(state: GitState) {
    if (!state.hadChanges || state.restored || !state.repoRoot) return;
    state.restored = true;

    const stashRef = await findStashRef(state.repoRoot);
    if (!stashRef) return;

    await git(state.repoRoot)`reset --hard HEAD`.nothrow().quiet();
    const result = await git(
        state.repoRoot,
    )`stash pop --quiet --index ${stashRef}`
        .nothrow()
        .quiet();

    if (result.exitCode !== 0) {
        echo(
            chalk.yellow(
                'Warning: stash pop had conflicts. Your changes are preserved in the stash — run `git stash show` to inspect.',
            ),
        );
    }

    if (state.hiddenIgnoreFiles?.length) {
        const files = state.hiddenIgnoreFiles;
        echo(
            chalk.yellow(
                `\nWarning: your working tree has unstaged changes in ${files.join(', ')}.\n` +
                    'The tasks run on a clean tree with only staged changes, so those edits were\n' +
                    'stashed. Files they ignore (e.g. generated code) come back as untracked in\n' +
                    'that tree, so the tasks will run on them too. If the edit belongs in this\n' +
                    'commit, stage it:\n' +
                    `    git add ${files.join(' ')}`,
            ),
        );
    }
}

async function findStashRef(repoRoot: string): Promise<string | null> {
    const list = (await git(repoRoot)`stash list --format=${'%gd %gs'}`.quiet())
        .stdout;
    for (const line of list.split('\n')) {
        if (line.includes(STASH_MSG)) {
            return line.split(' ')[0] ?? null;
        }
    }
    return null;
}

function restoreSync(state: GitState) {
    if (!state.hadChanges || state.restored || !state.repoRoot) return;
    state.restored = true;

    try {
        const list = execFileSync(
            'git',
            [
                '-c',
                'submodule.recurse=false',
                'stash',
                'list',
                '--format=%gd %gs',
            ],
            { cwd: state.repoRoot, encoding: 'utf8' },
        );
        for (const line of list.split('\n')) {
            if (line.includes(STASH_MSG)) {
                const ref = line.split(' ')[0];
                if (!ref) continue;
                execFileSync(
                    'git',
                    [
                        '-c',
                        'submodule.recurse=false',
                        'reset',
                        '--hard',
                        'HEAD',
                    ],
                    {
                        cwd: state.repoRoot,
                        stdio: 'ignore',
                    },
                );
                execFileSync(
                    'git',
                    [
                        '-c',
                        'submodule.recurse=false',
                        'stash',
                        'pop',
                        '--quiet',
                        '--index',
                        ref,
                    ],
                    {
                        cwd: state.repoRoot,
                        stdio: 'ignore',
                    },
                );
                break;
            }
        }
    } catch {
        // Stash is still in reflog if this fails
    }
}

export function registerRestoreOnExit(stateRef: GitState) {
    const onExit = () => restoreSync(stateRef);
    const onSignal = (code: number) => () => {
        restoreSync(stateRef);
        process.exit(128 + code);
    };
    process.on('exit', onExit);
    process.on('SIGINT', onSignal(2));
    process.on('SIGTERM', onSignal(15));
}
