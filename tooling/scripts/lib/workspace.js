import fs from 'node:fs';
import path from 'node:path';

const IGNORED_DIRS = new Set([
    'node_modules',
    '.git',
    '.next',
    '.turbo',
    'dist',
    'build',
    '.cache',
    'out',
    'coverage',
]);

const GLOB_CHARS_RE = /[*?[{(!]/;

/**
 * Normalizes a single `packages:` entry from `pnpm-workspace.yaml` to a POSIX
 * glob without leading `./` or trailing `/`.
 * @param {string} raw
 * @returns {string}
 */
function normalizePattern(raw) {
    let value = raw.trim();
    const quote = value[0];
    if (quote === "'" || quote === '"') {
        const endQuote = value.indexOf(quote, 1);
        value = endQuote === -1 ? value.slice(1) : value.slice(1, endQuote);
    } else {
        const commentIdx = value.search(/\s+#/);
        if (commentIdx !== -1) value = value.slice(0, commentIdx).trim();
    }
    const negated = value.startsWith('!');
    let body = negated ? value.slice(1) : value;
    body = body.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return negated ? `!${body}` : body;
}

/**
 * Extracts the top-level `packages:` list from `pnpm-workspace.yaml`.
 * @param {string} yamlText
 * @returns {string[]}
 */
function parseWorkspacePatterns(yamlText) {
    const lines = yamlText.split(/\r?\n/);
    let inPackages = false;
    /** @type {string[]} */
    const patterns = [];

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        if (!inPackages) {
            if (/^packages\s*:/.test(line)) inPackages = true;
            continue;
        }

        // Top-level key ends the `packages:` block.
        if (!/^\s/.test(line) && !trimmed.startsWith('-')) break;

        const match = line.match(/^\s*-\s+(.*)$/);
        if (match && match[1] !== undefined) {
            const pattern = normalizePattern(match[1]);
            if (pattern && pattern !== '!') patterns.push(pattern);
        }
    }
    return patterns;
}

/**
 * Reads a directory's `package.json` `name` field, or null if absent/invalid.
 * @param {string} dir
 * @returns {string | null}
 */
function readPackageName(dir) {
    try {
        const raw = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
        const pkg = JSON.parse(raw);
        return typeof pkg?.name === 'string' && pkg.name ? pkg.name : null;
    } catch {
        return null;
    }
}

/**
 * Lists candidate relative POSIX directories matching a single positive glob
 * pattern without spawning `pnpm` or scanning unrelated subtrees.
 * @param {string} repoRoot
 * @param {string} pattern
 * @returns {string[]}
 */
function collectDirsForPattern(repoRoot, pattern) {
    const segments = pattern.split('/');
    const hasGlobstar = segments.includes('**');
    const firstGlobIdx = segments.findIndex((seg) => GLOB_CHARS_RE.test(seg));

    if (firstGlobIdx === -1) {
        const abs = path.join(repoRoot, pattern);
        return fs.existsSync(path.join(abs, 'package.json')) ? [pattern] : [];
    }

    const baseSegments = segments.slice(0, firstGlobIdx);
    const startDir = path.join(repoRoot, ...baseSegments);
    if (!fs.existsSync(startDir)) return [];

    /** @type {string[]} */
    const out = [];
    const maxDepth = hasGlobstar ? Infinity : segments.length;

    /**
     * @param {string} absDir
     * @param {string} relDir
     * @param {number} depth
     */
    const walk = (absDir, relDir, depth) => {
        if (depth > maxDepth) return;
        let entries;
        try {
            entries = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
            const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
            const childAbs = path.join(absDir, entry.name);
            const childDepth = depth + 1;
            if (hasGlobstar || childDepth === maxDepth) {
                if (fs.existsSync(path.join(childAbs, 'package.json'))) {
                    out.push(childRel);
                }
            }
            if (childDepth < maxDepth) {
                walk(childAbs, childRel, childDepth);
            }
        }
    };

    const startRel = baseSegments.join('/');
    walk(startDir, startRel, baseSegments.length);
    return out;
}

/**
 * Discovers every package defined by `pnpm-workspace.yaml` — including the
 * workspace root project itself — directly from the filesystem (no `pnpm` spawn).
 *
 * @param {string} repoRoot
 * @returns {Promise<Map<string, string>>} package name -> posix path
 *   relative to repoRoot ('.' for the root package)
 */
export async function resolveWorkspacePackages(repoRoot) {
    const absRoot = path.resolve(repoRoot);
    const yamlPath = path.join(absRoot, 'pnpm-workspace.yaml');
    const yamlText = fs.readFileSync(yamlPath, 'utf8');
    const patterns = parseWorkspacePatterns(yamlText);
    const positives = patterns.filter((p) => !p.startsWith('!'));
    const negatives = patterns
        .filter((p) => p.startsWith('!'))
        .map((p) => p.slice(1));

    /** @type {Map<string, string>} */
    const packages = new Map();

    const rootName = readPackageName(absRoot);
    if (rootName) packages.set(rootName, '.');

    /** @type {Set<string>} */
    const candidates = new Set();
    for (const pattern of positives) {
        if (pattern === '.') continue;
        for (const rel of collectDirsForPattern(absRoot, pattern)) {
            candidates.add(rel);
        }
    }

    const sorted = [...candidates].sort();
    for (const relDir of sorted) {
        if (!positives.some((g) => path.posix.matchesGlob(relDir, g))) continue;
        if (negatives.some((g) => path.posix.matchesGlob(relDir, g))) continue;
        const name = readPackageName(path.join(absRoot, relDir));
        if (name) packages.set(name, relDir);
    }

    return packages;
}

/**
 * Returns every workspace package whose directory sits at or under
 * `subDir` (e.g. "apps"), keyed by name.
 *
 * @param {string} repoRoot
 * @param {string} subDir - path relative to repoRoot (or absolute)
 * @returns {Promise<Map<string, string>>} package name -> posix path relative to repoRoot
 */
export async function resolvePackagesUnder(repoRoot, subDir) {
    const packages = await resolveWorkspacePackages(repoRoot);
    const prefix = path
        .relative(repoRoot, path.resolve(repoRoot, subDir))
        .split(path.sep)
        .join('/');

    /** @type {Map<string, string>} */
    const matches = new Map();
    for (const [name, dir] of packages) {
        if (dir === prefix || dir.startsWith(`${prefix}/`)) {
            matches.set(name, dir);
        }
    }
    return matches;
}

/**
 * Resolves the workspace root directory by walking upward for
 * `pnpm-workspace.yaml` (no `pnpm` spawn).
 *
 * @param {string} [cwd] - any directory inside the workspace
 * @returns {Promise<string>}
 */
export async function getWorkspaceRoot(cwd = process.cwd()) {
    let dir = path.resolve(cwd);
    while (true) {
        if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) {
            throw new Error(
                `Could not find pnpm-workspace.yaml above "${path.resolve(cwd)}".`,
            );
        }
        dir = parent;
    }
}
