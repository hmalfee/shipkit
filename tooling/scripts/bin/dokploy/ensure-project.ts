import path from 'node:path';

import { chalk, echo, fs } from 'zx';

import type {
    DokployEnvironment,
    DokployProject,
} from '../../lib/dokploy/responses.ts';

import { dokploy as dp } from '../../lib/dokploy/index.ts';
import { formatError } from '../../lib/errors.ts';
import { appendGeneratedVars } from './utils.ts';

export async function ensureProject({ projectDir = '.', staging = false }) {
    let name: string;
    try {
        const pkgPath = path.resolve(projectDir, 'package.json');
        const pkg: unknown = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
        if (
            !pkg ||
            typeof pkg !== 'object' ||
            !('name' in pkg) ||
            typeof pkg.name !== 'string' ||
            !pkg.name
        ) {
            echo(
                chalk.red(
                    `package.json in ${projectDir} is missing "name" property.`,
                ),
            );
            process.exit(1);
        }
        name = pkg.name;
    } catch (err) {
        echo(
            chalk.red(
                `Could not determine project name from ${projectDir}: ${formatError(err)}`,
            ),
        );
        process.exit(1);
    }

    const projects = (await dp.project.All()) as DokployProject[];
    let project = projects.find((p) => p.name === name);

    if (project) {
        echo(
            chalk.green(
                `  Project -> existing "${name}" (${project.projectId})`,
            ),
        );
    } else {
        await dp.project.Create({ body: { name, description: '' } });

        const updatedProjects = (await dp.project.All()) as DokployProject[];
        project = updatedProjects.find((p) => p.name === name);

        if (!project) {
            echo(chalk.red(`Failed to find newly created project: ${name}`));
            process.exit(1);
        }

        echo(
            chalk.green(
                `  Project -> created "${name}" (${project.projectId})`,
            ),
        );
    }

    appendGeneratedVars([`DOKPLOY_PROJECT_ID=${project.projectId}`]);

    await ensureEnvironment(project.projectId, staging);

    return { projectId: project.projectId };
}

async function ensureEnvironment(projectId: string, staging: boolean) {
    if (!staging) {
        return;
    }

    const environments = (await dp.environment.ByProjectId({
        query: { projectId },
    })) as DokployEnvironment[];

    let env = environments.find((e) => e.name === 'staging');
    if (env?.environmentId) {
        echo(
            chalk.green(
                `  Environment -> existing "staging" (${env.environmentId})`,
            ),
        );
    } else {
        await dp.environment.Create({
            body: { name: 'staging', projectId },
        });

        const updated = (await dp.environment.ByProjectId({
            query: { projectId },
        })) as DokployEnvironment[];
        env = updated.find((e) => e.name === 'staging');
        if (!env?.environmentId) {
            echo(chalk.red('Failed to find newly created staging environment'));
            process.exit(1);
        }
        echo(
            chalk.green(
                `  Environment -> created "staging" (${env.environmentId})`,
            ),
        );
    }
}
