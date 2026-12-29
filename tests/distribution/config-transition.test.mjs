import {execFileSync, spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, it} from "vitest";

const team = ".agents/config/example.json";
const local = ".agents/config/example.local.json";
const privateValue = "private-marker-4501";
const target = {file: "example.json", operation: "run", key: "label"};
const source = "env:EXAMPLE_LABEL";
const mapping = "example/consumer-transition.json";
let temp, installation, project;

function write(root, file, data) {
    const name = path.join(root, file);
    fs.mkdirSync(path.dirname(name), {recursive: true});
    fs.writeFileSync(name, typeof data === "string" ? data : JSON.stringify(data));
}

function git(...args) {
    return execFileSync("git", args, {cwd: project, encoding: "utf8"});
}

beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "transition-"));
    installation = path.join(temp, "candidate A");
    project = path.join(temp, "consumer B");
    fs.cpSync(path.resolve(import.meta.dirname, "../fixtures/delivery/consumer"), project, {recursive: true});
    git("init", "--quiet");
    write(project, ".gitignore", ".env*.local\n.agents/config/*.local.json\n");
    write(project, ".env", "EXAMPLE_LABEL=team\nPLAYWRIGHT_GUI_BASE_URL=http://localhost\n");
    write(project, ".env.local", `EXAMPLE_LABEL='${privateValue}'\n`);
    write(project, ".env.dist", "EXAMPLE_LABEL=$(touch executed)\n");
    write(project, team, {label: "team"});
    write(project, local, {label: privateValue});
    write(installation, "example/consumer.json", {
        version: 1, ownConfig: "optional", validator: "validate.mjs",
        files: [{name: "example.json", template: "template.json", operations: {run: "optional"}}],
    });
    write(installation, "example/template.json", {});
    write(installation, "example/validate.mjs", `
        export function settings() {
            return {
                fields: {
                    label: {accept: value => typeof value === "string"},
                    timeout: {accept: Number.isInteger, matchesLegacy: (old, value) => String(value) === old},
                    doc: {accept: value => typeof value === "string"}
                },
                validate: values => values.label === "forbidden" ? "label" : undefined
            };
        }
    `);
    write(installation, mapping, {version: 1, mappings: {[source]: target}});
    write(installation, "fresh/consumer.json", {version: 1, ownConfig: "none"});
    const scripts = path.join(installation, "_shared/scripts");
    fs.mkdirSync(scripts, {recursive: true});
    for (const script of ["check-config-transition", "consumer-config", "repo-root", "is-main-module"]) {
        fs.copyFileSync(path.resolve(import.meta.dirname, `../../.agents/skills/_shared/scripts/${script}.mjs`),
            path.join(scripts, `${script}.mjs`));
    }
});
afterEach(() => fs.rmSync(temp, {recursive: true, force: true}));

function check(inventory = {[source]: "auto"}, environments = ["dev"]) {
    const result = spawnSync(process.execPath, [path.join(installation, "_shared/scripts/check-config-transition.mjs")], {
        cwd: project, encoding: "utf8", input: JSON.stringify({owners: {example: inventory, fresh: {}}, environments}),
    });
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain(privateValue);
    const report = JSON.parse(result.stdout);
    expect(result.status).toBe(report.status === "READY" ? 0 : 2);
    return report;
}

function snapshot() {
    return fs.readdirSync(project, {recursive: true, withFileTypes: true})
        .filter(entry => entry.isFile() && !entry.parentPath.includes("/.git/"))
        .map(entry => [entry.parentPath, entry.name, fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8")]);
}

it("checks independent layers without installing, writing, executing or requiring a history for fresh skills", () => {
    const before = snapshot();
    expect(check()).toEqual({status: "READY"});
    expect(snapshot()).toEqual(before);
    expect(git("status", "--short", "--untracked-files=all")).not.toContain("local");
});

it.each([[{}, "MISSING_TARGET"], [{label: "different"}, "VALUE_CONFLICT"]])(
    "blocks a lost or changed team value under a valid override", (data, code) => {
        write(project, team, data);
        const before = snapshot();
        expect(check()).toMatchObject({status: "BLOCKED", code, location: `.env:1 -> ${team}#label`});
        expect(snapshot()).toEqual(before);
    });

it("validates the final result with the owner even when both layers match", () => {
    write(project, ".env.local", "EXAMPLE_LABEL=forbidden\n");
    write(project, local, {label: "forbidden"});
    expect(check()).toMatchObject({code: "INVALID_COMBINATION", field: "label"});
});

it("checks old effective precedence and every environment, including test without .env.local", () => {
    write(project, ".env.dev", "EXAMPLE_LABEL=team\n");
    expect(check()).toMatchObject({code: "VALUE_CONFLICT"});
    write(project, ".env.dev.local", `EXAMPLE_LABEL=${privateValue}\n`);
    expect(check()).toEqual({status: "READY"});
    expect(check(void 0, ["dev", "test"])).toMatchObject({code: "VALUE_CONFLICT"});
    write(project, ".env.test.local", `EXAMPLE_LABEL=${privateValue}\n`);
    expect(check()).toMatchObject({code: "MANUAL_REVIEW"});
    expect(check(void 0, ["dev", "test"])).toEqual({status: "READY"});
});

it("never evaluates expressions, prints source text or accepts uncertain environments", () => {
    write(project, ".env.local", `EXAMPLE_LABEL="$(touch executed)${privateValue}"\n`);
    expect(check()).toMatchObject({code: "MANUAL_REVIEW", location: ".env.local:1"});
    expect(fs.existsSync(path.join(project, "executed"))).toBe(false);
    expect(check(void 0, [])).toMatchObject({code: "MANUAL_REVIEW"});
});

it("refuses a tracked, visible or malformed private layer without echoing its contents", () => {
    write(project, local, '{"label":"' + privateValue);
    expect(check()).toMatchObject({code: "INVALID_JSON"});
    write(project, ".gitignore", "");
    expect(check()).toMatchObject({code: "UNSAFE_LOCAL"});
    git("add", local);
    write(project, ".gitignore", "*.local.json\n");
    expect(check()).toMatchObject({code: "UNSAFE_LOCAL"});
});

it("blocks missing mappings and targets outside the declaration or owner model", () => {
    fs.unlinkSync(path.join(installation, mapping));
    expect(check()).toMatchObject({code: "MISSING_MAPPING"});
    for (const patch of [{file: "other.json"}, {operation: "other"}, {key: "absent"}]) {
        write(installation, mapping, {version: 1, mappings: {[source]: {...target, ...patch}}});
        expect(check()).toMatchObject({code: "INVALID_TARGET"});
    }
});

it("requires manual ownership for docs_map and legacy JSON and delegates domain equality", () => {
    write(project, "AGENTS.md", "docs_map:\n    MAIN_DOC: README.md\n");
    const doc = "docs:MAIN_DOC";
    const file = "file:.old/settings.json#timeout";
    write(installation, mapping, {version: 1, mappings: {
        [doc]: {...target, key: "doc"}, [file]: {...target, key: "timeout"},
    }});
    write(project, ".old/settings.json", {timeout: "30", unrelated: privateValue});
    write(project, team, {doc: "README.md"});
    write(project, local, {timeout: 30});
    expect(check({})).toMatchObject({code: "OWNERSHIP_REQUIRED", location: doc});
    expect(check({[doc]: "project"})).toMatchObject({code: "OWNERSHIP_REQUIRED", location: file});
    expect(check({[doc]: "project", [file]: "local"})).toEqual({status: "READY"});
    expect(check({[doc]: "project", [file]: "project"})).toMatchObject({code: "MISSING_TARGET"});
});

it("blocks a private-only value copied to the team file even if the private target also exists", () => {
    write(project, ".env", "GH_TOKEN='ignored;technical'\n");
    write(project, team, {label: privateValue});
    expect(check()).toMatchObject({code: "PRIVATE_IN_PROJECT"});
    fs.unlinkSync(path.join(project, team));
    expect(check()).toEqual({status: "READY"});
});

it("checks an independently delivered shared owner and ignores templates", () => {
    write(project, "AGENTS.md", "docs_map:\n    MAIN_DOC: README.md\n");
    write(installation, "_shared/consumer.json", {
        version: 1, ownConfig: "optional", validator: "validate.mjs",
        files: [{name: "_shared.json", template: "template.json", operations: {run: "optional"}}],
    });
    write(installation, "_shared/template.json", {});
    fs.copyFileSync(path.join(installation, "example/validate.mjs"), path.join(installation, "_shared/validate.mjs"));
    write(installation, "_shared/consumer-transition.json", {
        version: 1, mappings: {"docs:MAIN_DOC": {file: "_shared.json", operation: "run", key: "doc"}},
    });
    write(project, ".agents/config/_shared.json", {doc: "README.md"});
    const report = execFileSync(process.execPath, [path.join(installation, "_shared/scripts/check-config-transition.mjs")], {
        cwd: project, encoding: "utf8", input: JSON.stringify({owners: {_shared: {"docs:MAIN_DOC": "project"}}}),
    });
    expect(JSON.parse(report)).toEqual({status: "READY"});
});

it("preserves private reviewer slots, modes and timeout without publishing the profile", () => {
    const cli = path.resolve(import.meta.dirname, "../../.agents/skills/_shared/scripts/check-config-transition.mjs");
    function inspect() {
        const result = spawnSync(process.execPath, [cli], {cwd: project, encoding: "utf8",
            input: JSON.stringify({owners: {"task-plan": {}}, environments: ["dev"]})});
        expect(result.stderr).toBe("");
        expect(result.stdout).not.toContain(privateValue);
        return JSON.parse(result.stdout);
    }
    const profile = {harness: "codex", model: privateValue, thinking: "high", mode: "full-access"};
    const file = ".agents/config/task-plan.local.json";
    write(project, ".env", "PLAN_REVIEW_TIMEOUT_SECONDS=45\n");
    write(project, ".env.local", Object.entries(profile).map(([field, value]) =>
        `PLAN_REVIEW_2_${field.toUpperCase()}=${value}\n`).join(""));
    write(project, ".agents/config/task-plan.json", {review: {timeoutSeconds: 45}});
    for (const profiles of [[profile], [{}, {...profile, mode: "auto-review"}], [{}, profile, profile]]) {
        write(project, file, {review: {profiles}});
        expect(inspect().code).toBe("VALUE_CONFLICT");
    }
    write(project, file, {review: {profiles: [{}, profile]}});
    expect(inspect()).toEqual({status: "READY"});
    expect(git("status", "--short", "--untracked-files=all")).not.toContain("local");
    for (const profiles of [[{}, profile], [profile], [{...profile, model: "team"}, profile]]) {
        write(project, ".agents/config/task-plan.json", {review: {timeoutSeconds: 45, profiles}});
        expect(inspect().code).toBe("PRIVATE_IN_PROJECT");
    }

    // Only the mode was private. The local list must carry the other fields too.
    const shared = {...profile, model: "team", mode: "auto-review"};
    write(project, ".env", Object.entries(shared).map(([field, value]) =>
        `PLAN_REVIEW_1_${field.toUpperCase()}=${value}\n`).join(""));
    write(project, ".env.local", "PLAN_REVIEW_1_MODE=full-access\n");
    write(project, ".agents/config/task-plan.json", {review: {profiles: [shared]}});
    write(project, file, {review: {profiles: [{...shared, mode: "full-access"}]}});
    expect(inspect()).toEqual({status: "READY"});
});

it("maps empty shared settings to defaults and catches a divergent test profile", () => {
    const cli = path.resolve(import.meta.dirname, "../../.agents/skills/_shared/scripts/check-config-transition.mjs");
    const inspect = () => JSON.parse(spawnSync(process.execPath, [cli], {cwd: project, encoding: "utf8",
        input: JSON.stringify({owners: {_shared: {}}, environments: ["dev", "test"]})}).stdout);
    write(project, ".env", "SKILLS_STACK_PROFILE=\nCQRS_MONOLITH_STANDARD_OVERRIDES=\nBIN_PATH=\nCACHE_PATH=\n");
    write(project, ".agents/config/_shared.json", {
        project: {stackProfile: "generic", standards: {cqrsMonolith: false}},
        paths: {cache: "var/agent/cache"}, tools: {binPath: ""},
    });
    expect(inspect()).toEqual({status: "READY"});
    write(project, ".env.test", "SKILLS_STACK_PROFILE=php-symfony-postgres\n");
    expect(inspect()).toMatchObject({status: "BLOCKED", code: "VALUE_CONFLICT", location: expect.stringContaining(".env.test")});
});

it("compares all shared paths without rewriting the surrounding project rules", () => {
    const cli = path.resolve(import.meta.dirname, "../../.agents/skills/_shared/scripts/check-config-transition.mjs");
    const documentation = {
        MAIN_DOC: "docs/start.md", AGENT_RULES_DOC: "AGENTS.md", MODULE_INDEX_DOC: "docs/modules.md",
        MODULE_DOCS_GLOB: "docs/modules/*/README.md", SKILLS_INDEX_DOC: "docs/skills.md",
        HANDOFF_DOC: "var/handoff.md", TESTS_README: "tests/README.md", QUALITY_PROCEDURES_DOC: "docs/qa.md",
    };
    const legacy = {...documentation, COMMIT_MESSAGE_DIR: "/tmp/"};
    const block = Object.entries(legacy).map(([key, value]) => `    ${key}: ${value}`).join("\n");
    const rules = "# Local rules\nKeep this.\n```yaml\ndocs_map:\n" + block + "\n```\n## Workflow\nKeep that too.\n";
    write(project, "AGENTS.md", rules);
    const owners = {_shared: Object.fromEntries(Object.keys(legacy).map(key => ["docs:" + key, "project"]))};
    const inspect = () => JSON.parse(spawnSync(process.execPath, [cli], {cwd: project, encoding: "utf8",
        input: JSON.stringify({owners, environments: ["dev", "test"]})}).stdout);
    write(project, ".agents/config/_shared.json", {documentation, paths: {commitMessageDir: "/tmp/"}});
    expect(inspect()).toEqual({status: "READY"});
    write(project, ".agents/config/_shared.local.json", {documentation: {MAIN_DOC: privateValue}});
    expect(inspect()).toMatchObject({code: "VALUE_CONFLICT", location: expect.stringContaining("documentation.MAIN_DOC")});
    write(project, ".agents/config/_shared.local.json", {paths: {commitMessageDir: "/elsewhere"}});
    expect(inspect()).toMatchObject({code: "VALUE_CONFLICT", location: expect.stringContaining("paths.commitMessageDir")});
    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toBe(rules);
});

it("checks Slack and economics separately, including empty settings, private prices and report paths", () => {
    const cli = path.resolve(import.meta.dirname, "../../.agents/skills/_shared/scripts/check-config-transition.mjs");
    const inspect = owners => JSON.parse(spawnSync(process.execPath, [cli], {
        cwd: project, encoding: "utf8", input: JSON.stringify({owners, environments: ["dev"]}),
    }).stdout);
    const slack = {slack: {"file:.slack/config.json": "project"}};
    const owner = "opencode-workflow-economics";
    const owe = {[owner]: {"file:.owe/config.json": "project", "file:.owe/pricing.json": "local"}};
    const stem = ".agents/config/" + owner;
    write(project, ".slack/config.json", {});
    fs.mkdirSync(path.join(project, ".slack/user-token"));
    expect(inspect({slack: {}}).code).toBe("OWNERSHIP_REQUIRED");
    expect(inspect(slack).code).toBe("MISSING_TARGET");
    write(project, ".agents/config/slack.json", {});
    expect(inspect(slack).status).toBe("READY");
    write(project, ".agents/config/slack.local.json", {channels: ["COTHER"]});
    expect(inspect(slack).code).toBe("VALUE_CONFLICT");
    write(project, ".agents/config/slack.local.json", "{");
    const config = {privacy: {include_titles: false}};
    const pricing = {version: 1, currency: "USD", models: {}, metadata: {source: "fixture"}};
    write(project, ".owe/config.json", config);
    write(project, ".owe/pricing.json", pricing);
    write(project, ".env", "OWC_PATH=\n");
    write(project, stem + ".json", config);
    write(project, stem + ".pricing.local.json", pricing);
    expect(inspect(owe).status).toBe("READY");
    write(project, ".env", "OWC_PATH=reports\n");
    expect(inspect(owe).code).toBe("MISSING_TARGET");
    write(project, stem + ".json", {...config, reportsPath: "reports"});
    expect(inspect(owe).status).toBe("READY");
    write(project, stem + ".pricing.local.json", {...pricing, currency: "EUR"});
    expect(inspect(owe).code).toBe("VALUE_CONFLICT");
    write(project, stem + ".pricing.local.json", {...pricing, metadata: {}});
    expect(inspect(owe).code).toBe("VALUE_CONFLICT");
    write(project, stem + ".pricing.local.json", {...pricing, metadata: []});
    expect(inspect(owe).code).toBe("INVALID_VALUE");
});

it("checks all migrating owners together and restores the original private inputs after rollback", () => {
    const scripts = path.resolve(import.meta.dirname, "../../.agents/skills/_shared/scripts");
    const economics = "opencode-workflow-economics";
    const owners = {
        _shared: {}, "task-plan": {}, slack: {"file:.slack/config.json": "project"},
        [economics]: {"file:.owe/pricing.json": "local"}, "qa-run": {}, multienv: {},
    };
    const inspect = () => {
        const result = spawnSync(process.execPath, [path.join(scripts, "check-config-transition.mjs")], {
            cwd: project, encoding: "utf8", input: JSON.stringify({owners, environments: ["dev"]}),
        });
        expect(result.stdout + result.stderr).not.toContain(privateValue);
        return JSON.parse(result.stdout);
    };
    const price = {version: 1, currency: "USD", models: {}};
    write(project, ".env", "CACHE_PATH=var/team\nPLAN_REVIEW_TIMEOUT_SECONDS=120\n");
    write(project, ".env.local", "CACHE_PATH=var/" + privateValue + "\n");
    write(project, ".slack/config.json", {});
    write(project, ".owe/pricing.json", price);
    const original = snapshot();
    const files = {
        "_shared.json": {paths: {cache: "var/team"}},
        "_shared.local.json": {paths: {cache: "var/" + privateValue}},
        "task-plan.json": {review: {timeoutSeconds: 120}},
        "slack.json": {},
        [economics + ".pricing.local.json"]: price,
    };
    for (const [file, value] of Object.entries(files)) { write(project, ".agents/config/" + file, value); }
    expect(inspect()).toEqual({status: "READY"});
    write(project, ".agents/config/task-plan.json", {review: {timeoutSeconds: 60}});
    expect(inspect().code).toBe("VALUE_CONFLICT");
    for (const file of Object.keys(files)) { fs.unlinkSync(path.join(project, ".agents/config", file)); }
    expect(snapshot()).toEqual(original);
});
