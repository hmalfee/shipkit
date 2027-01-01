import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { $, chalk, echo, fs, sleep, spinner } from 'zx';

import type {
    DokployApiKey,
    DokployCompose,
    DokployProject,
    DokploySchedule,
} from '../../lib/dokploy/responses.ts';

import { dokploy as dp } from '../../lib/dokploy/index.ts';
import { formatError } from '../../lib/errors.ts';
import { timed } from '../../lib/timed.ts';

const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
}).trim();
const rootPkg: unknown = JSON.parse(
    readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
);
const packageManager =
    rootPkg &&
    typeof rootPkg === 'object' &&
    'packageManager' in rootPkg &&
    typeof rootPkg.packageManager === 'string'
        ? rootPkg.packageManager
        : '';
const PNPM_VERSION = packageManager.replace(/^pnpm@/, '') || 'latest';

// Ports
export const DEFAULT_DOKPLOY_PORT = 3000;
export const DEFAULT_REGISTRY_UI_PORT = 5001;

const SANDBOX_PROJECT = 'shipkit-sandbox';
export const SANDBOX_NETWORK = `${SANDBOX_PROJECT}_default`;

// Dokploy server instance: stands in for the deployment target (VPS).
const DOKPLOY_CONTAINER = 'dokploy-server';
export const DOKPLOY_HOST = 'dokploy'; // compose service name + hostname on the sandbox network
const DOKPLOY_IMAGE = 'shipkit/dokploy-server:local';
const DOKPLOY_DATA_VOLUME = `${SANDBOX_PROJECT}_dokploy-data`;
const DOKPLOY_ADMIN_EMAIL = 'admin@dokploy.local';
const DOKPLOY_ADMIN_PASSWORD = 'dokploy-admin-pw';
const DOKPLOY_APIKEY_FILE = path.join(os.tmpdir(), 'dokploy-server.apikey');

// Runner image: an ephemeral container per `run-act`, not managed by compose.
export const RUNNER_IMAGE = 'shipkit/runner:local';
// Persists actions/cache artifacts across ephemeral runs.
export const RUNNER_ACTION_CACHE_VOLUME = `${SANDBOX_PROJECT}_runner-action-cache`;
// Persists act's tool cache (node binary, cloned actions) across ephemeral runs.
export const RUNNER_TOOL_CACHE_VOLUME = `${SANDBOX_PROJECT}_runner-tool-cache`;
// Images pre-baked into the runner image filesystem and loaded into the inner
// dockerd on startup. Avoids remote pulls while keeping the runner ephemeral.
const RUNNER_PREBAKED_IMAGES = ['moby/buildkit:buildx-stable-1'];

// Runner → Dokploy SSH keypair: generated once, stored in the user cache.
const CI_SSH_KEY_FILE = path.join(
    os.homedir(),
    '.cache',
    'shipkit-sandbox',
    'id_ed25519',
);

// ---------------------------------------------------------------------------
// templates
// ---------------------------------------------------------------------------

// Pre-bakes SSH access and Dokploy installer prerequisites (`curl`, `iproute2`).
// `apk upgrade` runs first to resolve an Alpine openssh-client conflict when
// installing `openssh`. SSH host keys and sshd configuration (key-based root
// login, TCP forwarding) are set up at build time.
const DOKPLOY_DOCKERFILE = `FROM docker:27-dind
RUN apk upgrade --no-cache \\
 && apk add --no-cache openssh curl iproute2 \\
 && ssh-keygen -A \\
 && echo 'PermitRootLogin yes' >> /etc/ssh/sshd_config \\
 && echo 'PasswordAuthentication no' >> /etc/ssh/sshd_config \\
 && sed -i 's/^AllowTcpForwarding no/AllowTcpForwarding yes/g' /etc/ssh/sshd_config
`;

const PREBAKED_IMAGES_CMD = RUNNER_PREBAKED_IMAGES.length
    ? ` && mkdir -p /opt/docker-images \\\n` +
      RUNNER_PREBAKED_IMAGES.map(
          (img) =>
              ` && echo "Pre-baking ${img} into runner image..." \\\n` +
              ` && skopeo copy docker://${img} docker-archive:/opt/docker-images/${img.replace(/[/:]/g, '_')}.tar:${img}`,
      ).join(' \\\n')
    : '';

// Runner: catthehacker's ubuntu-latest lookalike plus act and a DinD-capable
// storage driver. act runs in -self-hosted mode on this container's own fs.
const RUNNER_DOCKERFILE = `FROM catthehacker/ubuntu:act-latest
RUN curl -sSL "https://github.com/nektos/act/releases/download/v0.2.94/act_Linux_$(uname -m | sed s/aarch64/arm64/).tar.gz" \\
    | tar -xz -C /usr/local/bin act \\
 && apt-get update -qq \\
 && apt-get install -y --no-install-recommends fuse3 fuse-overlayfs skopeo \\
 && rm -rf /var/lib/apt/lists/* \\
 && git config --global --add safe.directory '*' \\
 && corepack enable \\
 && corepack install -g pnpm@${PNPM_VERSION}${PREBAKED_IMAGES_CMD}
`;

// The host ports are injected through DOKPLOY_PORT and
// REGISTRY_UI_PORT so the compose file itself stays static. Only the host side
// is configurable; the container side is always the DEFAULT_*_PORT value.
const COMPOSE_YAML = `services:
    ${DOKPLOY_HOST}:
        image: ${DOKPLOY_IMAGE}
        container_name: ${DOKPLOY_CONTAINER}
        hostname: ${DOKPLOY_HOST}
        restart: 'no'
        privileged: true
        stop_grace_period: 30s
        healthcheck:
            test:
                [
                    'CMD-SHELL',
                    'wget --spider -q http://localhost:3000 || exit 1',
                ]
            interval: 3s
            timeout: 5s
            retries: 10000
            start_period: 20s
        environment:
            - DOCKER_TLS_CERTDIR=
            # Public half of the CI SSH keypair; passed in by compose().
            - CI_SSH_PUBKEY
        ports:
            - '\${DOKPLOY_PORT:-${DEFAULT_DOKPLOY_PORT}}:${DEFAULT_DOKPLOY_PORT}'
            - '444:443'
            - '81:80'
            - '\${REGISTRY_UI_PORT:-${DEFAULT_REGISTRY_UI_PORT}}:${DEFAULT_REGISTRY_UI_PORT}'
        volumes:
            - dokploy-data:/var/lib/docker
            - dokploy-etc:/etc/dokploy
        command:
            - sh
            - -c
            - |
                set -e
                export DOCKER_HOST=unix:///var/run/docker.sock
                mkdir -p /root/.ssh
                echo "$$CI_SSH_PUBKEY" > /root/.ssh/authorized_keys
                chmod 700 /root/.ssh && chmod 600 /root/.ssh/authorized_keys
                /usr/sbin/sshd
                dockerd-entrypoint.sh &
                DOCKERD_PID=$$!
                trap 'kill $$DOCKERD_PID; wait $$DOCKERD_PID' TERM INT
                echo "Waiting for Dokploy inner Docker daemon..."
                i=0
                until docker info >/dev/null 2>&1; do
                  i=$$((i+1))
                  echo "Not ready yet (attempt $$i)..."
                  sleep 1
                done
                echo "Dokploy inner Docker daemon is ready."
                if [ ! -f /var/lib/docker/.dokploy-installed ]; then
                  echo "Installing Dokploy (first run)..."
                  rm -f /.dockerenv
                  curl -sSL https://dokploy.com/install.sh | sh
                  touch /var/lib/docker/.dokploy-installed
                  echo "Dokploy install complete."
                else
                  echo "Dokploy already installed — skipping installer, just starting daemon."
                fi
                wait $$DOCKERD_PID
volumes:
    dokploy-data:
    dokploy-etc:
`;

const REGISTRY_COMPOSE_YAML = `services:
  registry:
    image: registry:3
    container_name: registry
    restart: unless-stopped
    environment:
      - REGISTRY_STORAGE_DELETE_ENABLED=true
      - "REGISTRY_HTTP_HEADERS_Access-Control-Allow-Origin=[\\"*\\"]"
      - "REGISTRY_HTTP_HEADERS_Access-Control-Allow-Methods=[HEAD,GET,OPTIONS,DELETE]"
      - "REGISTRY_HTTP_HEADERS_Access-Control-Allow-Credentials=[true]"
      - "REGISTRY_HTTP_HEADERS_Access-Control-Allow-Headers=[Authorization,Accept,Cache-Control]"
      - "REGISTRY_HTTP_HEADERS_Access-Control-Expose-Headers=[Docker-Content-Digest]"
    ports:
      - "5000:5000"
    volumes:
      - registry-data:/var/lib/registry
  registry-ui:
    image: joxit/docker-registry-ui:latest
    container_name: registry-ui
    restart: unless-stopped
    depends_on:
      - registry
    environment:
      - REGISTRY_TITLE=Local Registry
      - NGINX_PROXY_PASS_URL=http://registry:5000
      - SINGLE_REGISTRY=true
      - DELETE_IMAGES=true
    ports:
      - "5001:80"
volumes:
  registry-data:
`;

// Runs inside the Dokploy container against the inner Docker daemon. Removes
// everything Dokploy deployed (keeping Dokploy's own services: dokploy,
// dokploy-postgres, dokploy-redis, dokploy-traefik), then wipes Dokploy's DB
// and files.
const DOKPLOY_RESET = `
set -e
ids=$(docker ps -aq --filter label=com.docker.compose.project)
[ -z "$ids" ] || docker rm -f $ids
svcs=$(docker service ls --format '{{.Name}}' | grep -v -E '^dokploy(-postgres|-redis|-traefik)?$' || true)
[ -z "$svcs" ] || docker service rm $svcs
nets=$(docker network ls -q --filter label=com.docker.compose.project)
[ -z "$nets" ] || docker network rm $nets
vols=$(docker volume ls -q --filter label=com.docker.compose.project)
[ -z "$vols" ] || docker volume rm $vols
pg=$(docker ps -qf name=dokploy-postgres.1)
[ -n "$pg" ] || { echo 'dokploy-postgres is not running' >&2; exit 1; }
docker exec "$pg" psql -q -U dokploy -d dokploy -c 'SET client_min_messages TO warning; DROP SCHEMA public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS drizzle CASCADE;'
rm -rf /etc/dokploy/compose/* /etc/dokploy/applications/* /etc/dokploy/logs/* /etc/dokploy/schedules/*
docker service update --detach --force dokploy
`;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** `docker compose` for the sandbox project; YAML comes in on stdin, env fills its variables. */
const compose = (env: Record<string, string | undefined>, ...args: string[]) =>
    $({
        input: COMPOSE_YAML,
        stdio: ['pipe', 'inherit', 'inherit'],
        env: { ...process.env, ...env },
    })`docker compose -f - -p ${SANDBOX_PROJECT} ${args}`;

/** Reads the CI keypair, or null if it hasn't been generated yet. */
async function readSshKey() {
    const pub = `${CI_SSH_KEY_FILE}.pub`;
    if (!fs.existsSync(CI_SSH_KEY_FILE) || !fs.existsSync(pub)) {
        return null;
    }
    return {
        privateKey: await fs.readFile(CI_SSH_KEY_FILE, 'utf8'),
        publicKey: (await fs.readFile(pub, 'utf8')).trim(),
    };
}

/** For run-act: the key must already exist and match the container. */
export async function loadSshKey() {
    const key = await readSshKey();
    if (!key) {
        echo(
            chalk.red(
                `No sandbox SSH key at ${CI_SSH_KEY_FILE}.\nRecreate the sandbox: \`pnpm sandbox stop\` then \`pnpm sandbox start\`.`,
            ),
        );
        process.exit(1);
    }
    return key;
}

async function containerRunning(name: string): Promise<boolean> {
    const res = await $`docker inspect -f ${'{{.State.Running}}'} ${name}`
        .nothrow()
        .quiet();
    return res.exitCode === 0 && res.stdout.trim() === 'true';
}

export async function assertSandboxRunning() {
    if (!(await containerRunning(DOKPLOY_CONTAINER))) {
        echo(
            chalk.red(
                `Dokploy server instance ("${DOKPLOY_CONTAINER}") is not running.\nStart the sandbox with \`pnpm sandbox start\`.`,
            ),
        );
        process.exit(1);
    }
}

/** Where Dokploy is published on the host. */
export async function detectDokployUrl() {
    const res =
        await $`docker port ${DOKPLOY_CONTAINER} ${DEFAULT_DOKPLOY_PORT}/tcp`
            .nothrow()
            .quiet();
    const port = Number(res.stdout.split('\n')[0]?.split(':').pop());
    return `http://localhost:${port > 0 ? port : DEFAULT_DOKPLOY_PORT}`;
}

async function waitForDokploy(url: string) {
    const title = 'Waiting for Dokploy to be ready...';
    if (process.env.CI) echo(chalk.blue(title));
    const deadline = Date.now() + 20 * 60_000;
    let ready = false;
    await spinner(chalk.blue(title), async () => {
        while (Date.now() < deadline) {
            try {
                const res = await fetch(url, {
                    signal: AbortSignal.timeout(3000),
                });
                if (res.status < 500) {
                    ready = true;
                    return;
                }
            } catch {}
            await sleep(2000);
        }
    });
    if (!ready) {
        echo(chalk.red('Timed out waiting for Dokploy'));
        process.exit(1);
    }
    echo(chalk.green(`✓ Dokploy is ready at ${url}`));
}

// ---------------------------------------------------------------------------
// Dokploy bootstrap
// ---------------------------------------------------------------------------

/** Cached admin API key; creates the admin account + key on first use. */
export async function getOrCreateApiKey(
    url: string,
): Promise<{ apiKey: string; userId: string }> {
    // The dp client reads its config from process.env on first use; feed it the
    // sandbox URL here since this is the only place that knows it.
    process.env.DOKPLOY_URL = url;
    if (fs.existsSync(DOKPLOY_APIKEY_FILE)) {
        try {
            const cached: unknown = JSON.parse(
                await fs.readFile(DOKPLOY_APIKEY_FILE, 'utf8'),
            );
            if (
                cached &&
                typeof cached === 'object' &&
                'apiKey' in cached &&
                'userId' in cached &&
                typeof cached.apiKey === 'string' &&
                typeof cached.userId === 'string' &&
                cached.apiKey &&
                cached.userId
            ) {
                process.env.DOKPLOY_API_KEY = cached.apiKey;
                // Validate before trusting: cheap authenticated call; throws on a stale key.
                await dp.project.All();
                return { apiKey: cached.apiKey, userId: cached.userId };
            }
        } catch {}
    }
    echo(chalk.blue('Creating Dokploy admin account and API key...'));
    const post = (route: string, body: unknown) =>
        fetch(`${url}/api/auth/${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: url },
            body: JSON.stringify(body),
        });
    const credentials = {
        email: DOKPLOY_ADMIN_EMAIL,
        password: DOKPLOY_ADMIN_PASSWORD,
    };
    await post('sign-up/email', { ...credentials, name: 'Admin' }); // fails once admin exists; that's OK
    const signinRes = await post('sign-in/email', credentials);
    if (!signinRes.ok) {
        echo(
            chalk.red(
                `Dokploy admin sign-in failed (HTTP ${signinRes.status})\nReset it: \`pnpm sandbox stop\`, then \`pnpm sandbox start --clean\`.`,
            ),
        );
        process.exit(1);
    }
    // getSetCookie() returns all Set-Cookie headers as an array; keep only name=value.
    const cookie = signinRes.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ');
    const data = (await fetch(`${url}/api/auth/get-session`, {
        headers: { Cookie: cookie, Origin: url },
    }).then((r) => r.json())) as {
        user?: { id?: string };
        session?: { activeOrganizationId?: string };
    } | null;
    if (!data?.user?.id || !data?.session?.activeOrganizationId) {
        echo(chalk.red('Could not read the Dokploy admin session.'));
        process.exit(1);
    }
    // Bootstrap: no API key yet, authenticate with session cookie.
    process.env.DOKPLOY_COOKIE = cookie;
    const keyData = (await dp.user.CreateApiKey({
        body: {
            name: 'sandbox-bootstrap',
            rateLimitEnabled: false,
            metadata: { organizationId: data.session.activeOrganizationId },
        },
    })) as DokployApiKey;
    const created = { apiKey: keyData.key, userId: data.user.id };
    // Switch to API key auth for all subsequent dp.* calls.
    process.env.DOKPLOY_API_KEY = created.apiKey;
    delete process.env.DOKPLOY_COOKIE;
    await fs.writeFile(DOKPLOY_APIKEY_FILE, JSON.stringify(created, null, 2), {
        mode: 0o600,
    });
    echo(chalk.green('✓ Dokploy API key created and cached'));
    return created;
}

// ---------------------------------------------------------------------------
// public commands
// ---------------------------------------------------------------------------
export async function startSandbox({
    port,
    registryUiPort,
    clean,
}: {
    port: number;
    registryUiPort: number;
    clean: boolean;
}) {
    if (await containerRunning(DOKPLOY_CONTAINER)) {
        echo(
            chalk.red(
                'Sandbox is already running.\nUse `pnpm sandbox stop` to stop it first.',
            ),
        );
        process.exit(1);
    }
    const dokployUrl = `http://localhost:${port}`;
    // True if the Dokploy data volume exists (i.e. Dokploy was installed before).
    const hadData = (
        await $`docker volume inspect ${DOKPLOY_DATA_VOLUME}`.nothrow().quiet()
    ).ok;
    if (!hadData) await fs.remove(DOKPLOY_APIKEY_FILE);
    if (clean && !hadData)
        echo(chalk.gray('· No existing Dokploy data — nothing to clean'));

    // Per-machine CI keypair, generated on the first `start`. The public half
    // goes into the container (CI_SSH_PUBKEY); `run-act` injects the private
    // half into act. Nothing key-related is committed or kept in `.secrets`.
    let sshKey = await readSshKey();
    if (!sshKey) {
        echo(chalk.blue('Generating CI SSH keypair for sandbox...'));
        await fs.ensureDir(path.dirname(CI_SSH_KEY_FILE));
        await fs.remove(CI_SSH_KEY_FILE);
        await fs.remove(`${CI_SSH_KEY_FILE}.pub`);
        await $`ssh-keygen -q -t ed25519 -N ${''} -C sandbox-ci -f ${CI_SSH_KEY_FILE}`;
        sshKey = await readSshKey();
        if (!sshKey) {
            echo(chalk.red('Failed to read newly generated CI SSH keypair.'));
            process.exit(1);
        }
    }

    if (process.platform === 'linux') {
        const modulesConf = '/etc/modules-load.d/ipvs.conf';
        echo(chalk.blue('Checking ip_vs kernel modules...'));
        const loaded = new Set(
            (await $`lsmod`.quiet()).stdout
                .split('\n')
                .map((l) => l.split(/\s+/)[0]),
        );
        const missing = ['ip_vs', 'ip_vs_rr'].filter((m) => !loaded.has(m));
        if (missing.length) {
            echo(chalk.yellow(`Loading ${missing.join(', ')} (sudo)...`));
            for (const m of missing) await $`sudo modprobe ${m}`;
            if (!fs.existsSync(modulesConf)) {
                echo(chalk.yellow(`Persisting modules to ${modulesConf}...`));
                await $`printf 'ip_vs\\nip_vs_rr\\n' | sudo tee ${modulesConf} > /dev/null`;
            }
        }
        echo(chalk.green('✓ ip_vs modules ready'));
    }

    echo(
        chalk.blue(
            `Starting sandbox environment (Dokploy server :${port}, registry UI :${registryUiPort})...`,
        ),
    );
    try {
        await timed(
            'build dokploy image',
            () =>
                $({
                    input: DOKPLOY_DOCKERFILE,
                })`docker build -t ${DOKPLOY_IMAGE} -`,
        );
        await timed('compose up', () =>
            compose(
                {
                    DOKPLOY_PORT: String(port),
                    REGISTRY_UI_PORT: String(registryUiPort),
                    CI_SSH_PUBKEY: sshKey.publicKey,
                },
                'up',
                '-d',
            ),
        );
        // Overlaps with Dokploy's first-run installer.
        await timed(
            'build runner image',
            () =>
                $({
                    input: RUNNER_DOCKERFILE,
                })`docker build -t ${RUNNER_IMAGE} -`,
        );
        await timed('dokploy ready', () => waitForDokploy(dokployUrl));
        if (clean && hadData) {
            // Wipes Dokploy's DB + files but keeps the inner Docker layer, so
            // there is no reinstall. Requires Dokploy to have run its
            // migrations at least once.
            await timed('reset dokploy state', async () => {
                echo(
                    chalk.yellow(
                        'Cleaning Dokploy instance state (DB + filesystem, keeping Docker layer)...',
                    ),
                );
                await $`docker exec ${DOKPLOY_CONTAINER} sh -c ${DOKPLOY_RESET}`;
                await fs.remove(DOKPLOY_APIKEY_FILE);
                echo(
                    chalk.green(
                        '✓ Dokploy state wiped — waiting for fresh startup...',
                    ),
                );
            });
            await timed('dokploy ready (after reset)', () =>
                waitForDokploy(dokployUrl),
            );
        }
        await timed('setup dokploy', async () => {
            echo(chalk.blue('Setting up Dokploy instance...'));
            const { userId } = await getOrCreateApiKey(dokployUrl);

            // Registry project + compose service
            let project = ((await dp.project.All()) as DokployProject[]).find(
                (p) => p.name === 'registry',
            );
            if (!project) {
                echo(chalk.blue('Creating registry project...'));
                await dp.project.Create({
                    body: { name: 'registry', description: 'Local registry' },
                });
                project = ((await dp.project.All()) as DokployProject[]).find(
                    (p) => p.name === 'registry',
                );
            }
            const environment = project?.environments?.find(
                (e) => e.name === 'production',
            );
            if (!environment) {
                echo(
                    chalk.red(
                        'Could not find "production" environment in registry project.',
                    ),
                );
                process.exit(1);
            }
            if (!environment.compose?.some((c) => c.name === 'registry')) {
                echo(chalk.blue('Creating registry compose service...'));
                const registryCompose = (await dp.compose.Create({
                    body: {
                        name: 'registry',
                        environmentId: environment.environmentId,
                        composeType: 'docker-compose',
                        sourceType: 'raw',
                        composeFile: REGISTRY_COMPOSE_YAML,
                    },
                })) as DokployCompose;
                await dp.compose.Deploy({
                    body: { composeId: registryCompose.composeId },
                });
                echo(chalk.green('✓ Registry compose deployed'));
            } else {
                echo(chalk.gray('· Registry compose already exists'));
            }

            // Registry GC cron
            const schedules = (await dp.schedule.List({
                query: { id: userId, scheduleType: 'dokploy-server' },
            })) as DokploySchedule[];
            if (!schedules.some((s) => s.name === 'Registry GC')) {
                echo(chalk.blue('Creating registry GC cron schedule...'));
                await dp.schedule.Create({
                    body: {
                        name: 'Registry GC',
                        scheduleType: 'dokploy-server',
                        cronExpression: '0 3 * * *',
                        command:
                            'docker exec registry registry garbage-collect /etc/distribution/config.yml --delete-untagged',
                        enabled: true,
                    },
                });
                echo(chalk.green('✓ Registry GC cron created (0 3 * * *)'));
            } else {
                echo(chalk.gray('· Registry GC cron already exists'));
            }

            echo(chalk.green('✓ Dokploy instance fully ready'));
            echo(
                chalk.green(
                    `  Registry UI → http://localhost:${registryUiPort}`,
                ),
            );
            echo(chalk.green(`  Dokploy     → ${dokployUrl}`));
            echo(chalk.cyan(`  Admin email → ${DOKPLOY_ADMIN_EMAIL}`));
            echo(chalk.cyan(`  Admin pass  → ${DOKPLOY_ADMIN_PASSWORD}`));
        });
    } catch (err) {
        echo(
            chalk.red(
                `${formatError(err)}\nInstance left running. Inspect with \`docker logs ${DOKPLOY_CONTAINER}\`, or run \`pnpm sandbox stop\` to clean up.`,
            ),
        );
        process.exit(1);
    }
    echo(
        chalk.cyan(
            '\nSandbox is running (Dokploy server). A fresh runner container is created for each `run-act`.\nRun a workflow: `pnpm sandbox run-act`.\nStop: `pnpm sandbox stop` (keeps containers) or `pnpm sandbox stop --rm` (removes containers).',
        ),
    );
}

export async function stopSandbox({ rm }: { rm: boolean }) {
    if (rm) {
        echo(chalk.blue('Removing sandbox (containers + network)...'));
        await compose({}, 'down');
        echo(chalk.green('✓ Sandbox stopped and removed (volumes kept)'));
    } else {
        echo(chalk.blue('Stopping sandbox (keeping containers)...'));
        await compose({}, 'stop');
        echo(
            chalk.green(
                '✓ Sandbox stopped (containers, network and volumes kept)',
            ),
        );
    }
}
