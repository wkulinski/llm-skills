import {readFileSync} from "node:fs";
const raw = () => JSON.parse(readFileSync(new URL("../../../.agents/skills/multienv/templates/multienv.dist.json", import.meta.url), "utf8"));

export function collecta() {
    const data = raw();
    Object.assign(data, {namespace: "collecta", marker: ".collecta-env", labelPrefix: "com.collecta.", attemptEnvironment: "COLLECTA_TEMPLATE_ATTEMPT", maxIssue: 4553,
        git: {baseRef: "origin/develop", branchPrefix: "issue/", branchName: "issue/{issue}-{slug}"}});
    Object.assign(data.names, {projectBase: "collecta-{alias}", templateVolumeName: "collecta-tpl-{kind}-{key}"});
    data.ports = {base: 20000, issueStep: 10, offsets: {http: 0, db: 1, testDb: 2, sftp: 3, redis: 4, s3: 5, filer: 6}, dev: ["http", "db", "sftp", "redis", "s3", "filer"], test: ["testDb"]};
    data.features = Object.fromEntries(Object.keys(data.features).map(name => [name, true]));
    data.stack.sharedVolumes = ["collecta-composer-cache", "collecta-yarn-cache"];
    data.stack.sharedNetworks = ["collecta-edge"];
    data.stack.volumes.dev = ["db_data", "redis_data", "seaweedfs_data"];
    for (const kind of ["dev", "test"]) {
        data.stack.composeFiles[kind] = {local: [`.docker/docker-compose.${kind === "dev" ? "dev" : "test.loc"}.yaml`, `.docker/docker-compose.worktree.${kind}.yaml`, ".worktree/config/skills-installation.yaml"], ci: [`.docker/docker-compose.${kind === "dev" ? "dev" : "test"}.yaml`], edge: [`.docker/docker-compose.worktree-edge.${kind}.yaml`]};
        Object.assign(data.database.kinds[kind], {volumeKey: "db_data", mountPath: "/var/lib/postgresql", application: {role: "collecta", database: `collectaprime_${kind}`, passwordEnvironment: "DB_PASS", host: "db", port: 5432}, template: {role: "collecta", database: `collectaprime_${kind}`, passwordEnvironment: "POSTGRES_PASSWORD"}});
    }
    data.stack.environmentFiles = {dev: [".env.dev", ".env.dev.local", ".env.worktree.local"], test: [".env.test", ".env.worktree.local"]};
    data.stack.unsetEnvironment = ["APP_ENV", "APP_DEBUG", "APP_SECRET", "DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASS", "DATABASE_URL"];
    data.stack.profiles = {dev: ["tools"], test: []};
    data.stack.imageTag = {dev: "collectaprime-php:dev-{hash}", test: "collectaprime-php:test-{hash}"};
    data.stack.imageInputs = {dev: [".docker/php"], test: [".docker/php"]};
    const seeds = ["src/Vindication/Application/Service/Fixture", "src/Vindication/Application/UseCase/Command/LoadVindicationFixture", "tests/_support/Command/TestSetupCliCommand.php", "tests/_support/Fixture"].map(entry => ({path: entry}));
    const migrationPaths = ["^migrations$", "^src/[^/]+/Infrastructure/(?:Persistence/Doctrine|Doctrine)/Migration$"];
    data.templates = {projectName: "collecta-tpl-{key}", imageTag: "collecta-tpl-app:{commit}-{kind}", kinds: {
        dev: {composeFile: ".docker/docker-compose.dev.yaml.dist", migrationPaths, seedPaths: [...seeds, {path: "src/Core/UI/Command/UserMegaRoleCliCommand.php", optional: true}]},
        test: {composeFile: ".docker/docker-compose.test.loc.yaml.dist", migrationPaths, seedPaths: seeds},
    }};
    data.migrationPaths = ["^migrations/", "^src/[^/]+/Infrastructure/(?:Persistence/Doctrine|Doctrine)/Migration/"];
    data.edge = {composeFile: ".docker/edge/docker-compose.edge.yaml", projectName: "collecta-edge", service: "tailscale", stateVolume: "collecta-edge_tailscale-state", network: "collecta-edge", configDirectory: ".worktree/config/edge", configEnvironment: "COLLECTA_EDGE_CONFIG_DIR", webAlias: "{alias}-web", webPort: 80};
    data.hooks = {module: "tools/env/hooks.mjs"};
    const wrappers = ["bin/proxy/composer", "bin/proxy/yarn", "Makefile"].map(entry => ({path: entry, marker: "COLLECTA_DEPENDENCY_WRITER_PROTOCOL=4"}));
    data.commands = [
        {id: "composer", operation: "devDependencies", mode: "service", service: "app", args: ["composer", "install", "--no-interaction", "--prefer-dist", "--no-scripts"], completion: "Installer and evidence publication succeed.", resume: "Reuse matching input and output evidence.", evidence: {inputs: ["composer.json", "composer.lock", "symfony.lock", "auth.json", ".docker/php"].map(entry => ({path: entry})), readyFiles: ["vendor/autoload.php", "vendor/composer/installed.json"], sharedDirectories: ["vendor"], allowedSymlinkTargets: ["vendor"], environmentPrefixes: ["COMPOSER_"], ownershipDirectories: [], wrappers, qualificationHook: "qualifyComposer", readinessHook: "composerReady"}},
        {id: "yarn", operation: "devDependencies", mode: "service", service: "node", user: "1000:1000", args: ["yarn", "install", "--immutable"], completion: "Installer and evidence publication succeed.", resume: "Reuse matching input and output evidence.", evidence: {inputs: ["package.json", "yarn.lock", ".yarnrc.yml", ".npmrc", ".yarn/patches", ".docker/node"].map(entry => ({path: entry})), readyFiles: ["node_modules/.yarn-state.yml", ".yarn/install-state.gz"], sharedDirectories: ["node_modules", ".yarn/install-state.gz"], allowedSymlinkTargets: ["vendor", "node_modules"], environmentPrefixes: ["YARN_"], ownershipDirectories: ["node_modules", ".yarn"], wrappers, qualificationHook: "qualifyYarn"}},
        {id: "assets", operation: "devDependencies", mode: "service", service: "node", user: "1000:1000", args: ["yarn", "build"], completion: "Production assets and evidence publication succeed.", resume: "Build again when evidence is stale.", evidence: {inputs: [{path: "src", include: ["*.js", "*.ts", "*.css", "*.scss"]}, {path: "assets"}, {path: "webpack.config.js"}], readyFiles: ["public/build/manifest.json", "public/build/entrypoints.json"], sharedDirectories: ["public/build"], allowedSymlinkTargets: ["public/build"], environmentPrefixes: ["NODE_", "YARN_"], ownershipDirectories: ["public/build"], wrappers, qualificationHook: "qualifyAssets", readinessHook: "assetsReady"}},
    ];
    data.launcherName = "bin/env";
    data.workspace.environmentFiles = [{path: ".env.worktree.local", template: [
        "# Generated by bin/env. Do not edit; rerun bin/env up to refresh.", "ENV_ISSUE={issue}", "ENV_ISSUE_TITLE='{title}'", "ENV_ALIAS={alias}", "ENV_PROJECT_BASE={projectBase}", "ENV_EDGE={edgeEnabled}", "ENV_RUNTIME_MODE={runtimeMode}", "ENV_TEST_ON_DEMAND=1", "HOST_BIND_IP=127.0.0.1", "WEB_PORT={port.http}", "DB_PORT_HOST={port.db}", "DB_TEST_PORT_HOST={port.testDb}", "SFTP_PORT={port.sftp}", "REDIS_PORT_HOST={port.redis}", "S3_PORT={port.s3}", "FILER_PORT={port.filer}", "APP_IMAGE={appImage}", "APP_IMAGE_TEST={appImageTest}", "DEFAULT_URI={defaultUri}", "SESSION_COOKIE_NAME=PHPSESSID_{alias}", "REMEMBER_ME_COOKIE_NAME=REMEMBERME_{alias}", "",
    ].join("\n")}];
    return data;
}

