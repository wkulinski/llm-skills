import {describe, expect, it} from "vitest";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {composePreview, composeOperation, composeSelection, composeInvocation} from "../../../.agents/skills/_shared/scripts/multienv/compose-invocation.mjs";

const unsetEnvironment = ["APP_ENV", "APP_DEBUG", "APP_SECRET", "DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASS", "DATABASE_URL", "TENANT_ID", "TEST_TENANT_PUBLIC_ID", "MESSENGER_TRANSPORT_DSN", "EMAIL_CORE_PROVIDER_TYPE", "EMAIL_CORE_MICROSOFT_GRAPH_TENANT_ID", "EMAIL_CORE_MICROSOFT_GRAPH_CLIENT_ID", "EMAIL_CORE_MICROSOFT_GRAPH_CLIENT_SECRET", "EMAIL_CORE_MICROSOFT_GRAPH_MAILBOX_USER_ID", "EMAIL_CORE_SMTP_HOST", "EMAIL_CORE_SMTP_PORT", "EMAIL_CORE_SMTP_USERNAME", "EMAIL_CORE_SMTP_PASSWORD", "EMAIL_CORE_SMTP_ENCRYPTION", "EMAIL_CORE_SENDER_EMAIL", "EMAIL_NON_PROD_RECIPIENT_ALLOWLIST"];
const kinds = Object.fromEntries(["dev", "test"].map(kind => [kind, {
    composeFiles: {local: [`${kind}.yaml`], worktree: [`${kind}.worktree.yaml`], ci: [`${kind}.ci.yaml`], edge: [`${kind}.edge.yaml`]},
    environmentFiles: [`.env.${kind}`, ...(kind === "dev" ? [".env.dev.local"] : []), ".env.worktree.local"],
    profiles: kind === "dev" ? ["tools"] : [],
    variants: {logging: {composeFiles: ["logging.yaml"], profiles: ["logging"]}},
}]));
const config = normalizeConfiguration({version: 2, namespace: "example", git: {baseRef: "origin/main"},
    ports: {base: 20000, issueStep: 10, bindings: {http: {offset: 0, kinds: ["dev", "test"]}}},
    stack: {image: {tag: "example:{kind}"}, services: {database: "db", application: "app", web: "web"}, unsetEnvironment, kinds}});

describe("one Compose invocation", () => {
    it.each(["dev", "test"])("removes the %s template credential after merging all inputs", kind => {
        const protectedConfig = {...config, database: {kinds: {[kind]: {template: {passwordEnvironment: "BUILD_ONLY"}}}}};
        const selection = composeSelection(protectedConfig, {worktree: "/root", issue: 7, kind});
        const environment = {BUILD_ONLY: "marker", COMPOSE_ENV_FILES: "other"};
        const {env} = composeInvocation(protectedConfig, selection, {environment, extraEnvironment: environment});
        expect(env).not.toHaveProperty("BUILD_ONLY");
        expect(env).not.toHaveProperty("COMPOSE_ENV_FILES");
        expect(env.COMPOSE_DISABLE_ENV_FILE).toBe("true");
        expect(environment.BUILD_ONLY).toBe("marker");
    });

    it("rejects extra run mounts only before the service", () => {
        for (const flag of ["-v", "-vdata:/cache", "--volume=data:/cache", "--mount"]) {
            expect(() => composeOperation(["run", "--rm", flag, "app"])).toThrow("mounts");
            expect(composeOperation(["run", "app", "command", flag]).action).toBe("run");
        }
    });

    it("hides entrypoint arguments, attached assignments and flag-shaped credentials", () => {
        for (const args of [
            ["run", "--entrypoint", "sh", "app", "private"],
            ["run", "--entrypoint=sh", "app", "private"],
            ["exec", "-eNAME=private", "app", "sh", "-c", "private"],
            ["exec", "app", "tool", "--password", "--private"],
        ]) {
            expect(composePreview({args: []}, composeOperation(args))).not.toContain("private");
        }
    });
    it("separates Compose help from container arguments and option values", () => {
        expect(() => composeOperation(["--profile", "tools", "config"])).toThrow("launcher options");
        for (const args of [["up", "--help"], ["--ansi", "never", "up", "-d", "-h"], ["exec", "-T", "--help"], ["run", "--rm", "--help"]]) {
            expect(composeOperation(args)).toMatchObject({help: true, onDemand: false, mutating: false});
        }
        for (const args of [["exec", "app", "tool", "--help"], ["run", "--rm", "app", "-h"], ["exec", "-e", "--help", "app", "true"], ["run", "--", "app", "--help"]]) {
            expect(composeOperation(args).onDemand).toBe(true);
        }
    });
    it.each(["dev", "test"].flatMap(kind => ["local", "ci"].flatMap(mode => [false, true].map(edgeEnabled => ({kind, mode, edgeEnabled})))))
    ("selects $kind/$mode/edge=$edgeEnabled and isolates all declared names", context => {
        const selected = composeSelection(config, {worktree: "/project", issue: 7, ...context});
        const {args, env} = composeInvocation(config, selected, {environment: {...Object.fromEntries(unsetEnvironment.map(name => [name, "host-collision"])), SAFE: "kept", COMPOSE_PROJECT_NAME: "foreign"},
            values: {APP_IMAGE: "image:dev", APP_IMAGE_TEST: "image:test"}, environmentOverlay: "/identity.json", databaseOverlay: "/database.json", attempt: "owned:attempt"});
        expect(args).toEqual([
            "-f", `/project/${context.kind}${context.mode === "ci" ? ".ci" : ""}.yaml`,
            ...(context.mode === "local" ? ["-f", `/project/${context.kind}.worktree.yaml`] : []),
            ...(context.edgeEnabled ? ["-f", `/project/${context.kind}.edge.yaml`] : []),
            "-f", "/identity.json", "-f", "/database.json",
            ...kinds[context.kind].environmentFiles.flatMap(file => ["--env-file", `/project/${file}`]),
            "--project-name", `example-i7-${context.kind}`, ...(context.kind === "dev" ? ["--profile", "tools"] : []),
        ]);
        for (const name of unsetEnvironment) { expect(env).not.toHaveProperty(name); }
        expect(env.APP_IMAGE).toBe(`image:${context.kind}`);
        expect(env.SAFE).toBe("kept"); expect(env.MULTIENV_EXAMPLE_ATTEMPT).toBe("owned:attempt");
        expect(env).not.toHaveProperty("COMPOSE_PROJECT_NAME");
    });
    it.each(["dev", "test"])("selects main %s without worktree metadata", kind => {
        const selection = composeSelection(config, {worktree: "/project", issue: null, kind, projectName: `main-${kind}`});
        expect(selection.files).toEqual([`/project/${kind}.yaml`]);
        expect(selection.environmentFiles).not.toContain("/project/.env.worktree.local");
        const {env} = composeInvocation(config, selection, {environment: {DB_HOST: "host", EMAIL_CORE_SMTP_HOST: "host", APP_IMAGE: "host:image"}, values: {APP_IMAGE: "image:dev", APP_IMAGE_TEST: "image:test"}});
        expect(env.DB_HOST).toBe(kind === "dev" ? "host" : void 0);
        expect(env.EMAIL_CORE_SMTP_HOST).toBe(kind === "dev" ? "host" : void 0);
        expect(env.APP_IMAGE).toBe(kind === "dev" ? "host:image" : "image:test");
    });
    it.each([
        ["shell:test", "shell:dev", "file:test", "file:dev", "shell:test"],
        ["shell:test", "shell:dev", "", "", "shell:test"],
        ["", "shell:dev", "file:test", "file:dev", "file:test"],
        [" ", "shell:dev", "", "file:dev", "shell:dev"],
        ["", "", "", "file:dev", "file:dev"],
        ["", "", "", "", void 0],
    ])("maps the main TEST image from shell (%s, %s) and files (%s, %s)", (test, shared, fileTest, fileShared, expected) => {
        const selection = composeSelection(config, {worktree: "/project", issue: null, kind: "test", projectName: "main-test"});
        const custom = {...config, stack: {...config.stack, imageEnvironment: {test: "SERVICE_IMAGE"}}};
        const {env} = composeInvocation(custom, selection, {environment: {SERVICE_IMAGE_TEST: test, SERVICE_IMAGE: shared},
            values: {SERVICE_IMAGE_TEST: fileTest, SERVICE_IMAGE: fileShared}});
        expect(env.SERVICE_IMAGE).toBe(expected);
    });
    it("selects logging and replaces the base env-file before local overlays", () => {
        const selection = composeSelection(config, {worktree: "/project", issue: 7, kind: "dev", variant: "logging", envFile: "custom.env"});
        expect(selection.environmentFiles).toEqual(["/project/custom.env", "/project/.env.dev.local", "/project/.env.worktree.local"]);
        expect(selection.files.at(-1)).toBe("/project/logging.yaml");
        expect(selection.profiles).toEqual(["tools", "logging"]);
        expect(() => composeSelection(config, {worktree: "/project", issue: 7, kind: "test", variant: "unknown"})).toThrow("Unknown");
        expect(() => composeSelection(config, {worktree: "/project", issue: null, kind: "dev"})).toThrow("mainProjects");
    });
});
