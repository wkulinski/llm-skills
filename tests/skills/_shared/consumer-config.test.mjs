import {execFileSync, spawnSync} from "node:child_process";
import {copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, it} from "vitest";
import {discoverConsumerConfig, readConsumerConfig} from "../../../.agents/skills/_shared/scripts/consumer-config.mjs";

let root;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "consumer-")); });
afterEach(() => { rmSync(root, {recursive: true, force: true}); });

function write(name, content) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

const none = {version: 1, ownConfig: "none"};
const discover = () => discoverConsumerConfig("example", root);

function install(owner, mode = "optional") {
    const validator = "scripts/validate.mjs";
    const template = `templates/${owner}.dist.json`;
    write(`${owner}/${validator}`, 'throw new Error("do not execute")');
    write(`${owner}/${template}`, {});
    const files = [{name: `${owner}.json`, template, operations: {run: mode}}];
    const declaration = {version: 1, ownConfig: mode, validator, files};
    write(`${owner}/consumer.json`, declaration);
    return declaration;
}

it("distinguishes an explicit absence of settings from an incomplete delivery", () => {
    write("example/consumer.json", none);
    expect(discover()).toMatchObject({...none, files: [], shared: {}, dependencies: {required: [], conditional: {}}});
});

it("resolves shared keys independently of own files and reports the failing owner", () => {
    const shared = {run: ["paths.cache"]};
    write("example/consumer.json", {...none, shared});
    expect(discover).toThrow(expect.objectContaining({owner: "_shared", code: "REQUIREMENTS_UNKNOWN"}));
    install("_shared");
    expect(discover()).toMatchObject({
        shared, ownConfig: "none",
        sharedConfig: {ownConfig: "optional", files: [{local: ".agents/config/_shared.local.json"}]},
    });
});

it("discovers an optional file without requiring shared assets", () => {
    install("example");
    expect(discover()).toMatchObject({ownConfig: "optional", files: [{operations: {run: "optional"}}]});
});

it("preserves domain names, per-operation modes and dependency conditions without executing validators", () => {
    const declaration = install("example", "required");
    declaration.files[0].operations.preview = "optional";
    const template = "templates/example.pricing.dist.json";
    write(`example/${template}`, {});
    declaration.files.push({name: "example.pricing.json", template, operations: {run: "optional"}});
    const dependencies = {required: ["context-refresh"], conditional: {run: ["qa-run"]}};
    write("example/consumer.json", {...declaration, dependencies});
    expect(discover()).toMatchObject({
        ownConfig: "required", dependencies,
        files: [
            {project: ".agents/config/example.json", local: ".agents/config/example.local.json",
                operations: {run: "required", preview: "optional"}},
            {project: ".agents/config/example.pricing.json", local: ".agents/config/example.pricing.local.json"},
        ],
    });
});

it.each([undefined, {...none, version: 2}])("reports unknown requirements for %j", declaration => {
    if (declaration) { write("example/consumer.json", declaration); }
    expect(discover).toThrow(expect.objectContaining({owner: "example", code: "REQUIREMENTS_UNKNOWN"}));
});

it.each([
    "{", {}, {...none, ownConfig: "invalid"}, {...none, ownConfig: "required"},
    {...none, shared: {run: "paths.cache"}}, {...none, dependencies: {conditional: {run: ["qa-run"]}}},
    {...none, dependencies: {required: ["../other"]}}, {...none, unexpected: true},
])("rejects malformed declaration %j", declaration => {
    write("example/consumer.json", declaration);
    expect(discover).toThrow(expect.objectContaining({owner: "example", code: "DELIVERY_ERROR"}));
});

it.each([
    {name: "example.local.json"}, {name: "../example.json"}, {template: "../../outside.json"},
    {template: "/etc/passwd"}, {template: "missing.json"}, {schema: "missing.json"},
    {operations: {}}, {operations: {run: "required"}},
])("rejects inconsistent or undeliverable file %j", patch => {
    const declaration = install("example");
    Object.assign(declaration.files[0], patch);
    write("example/consumer.json", declaration);
    expect(discover).toThrow(expect.objectContaining({owner: "example", code: "DELIVERY_ERROR"}));
});

it("blocks symlinked parents and invalid owner paths before reading files", () => {
    symlinkSync(tmpdir(), path.join(root, "example"));
    expect(discover).toThrow(/example: Symlink forbidden/u);
    expect(() => discoverConsumerConfig("../example", root)).toThrow(/Invalid owner/u);
});

it("identifies missing shared assets and rejects a symlink in a nested resource path", () => {
    write("example/consumer.json", {...none, shared: {run: ["paths.cache"]}});
    const config = install("_shared");
    config.validator = "invalid/validate.mjs";
    write("_shared/consumer.json", config);
    expect(discover).toThrow(/_shared: Missing resource: invalid\/validate.mjs/u);
    symlinkSync(tmpdir(), path.join(root, "_shared/invalid"));
    expect(discover).toThrow(/_shared: Symlink forbidden/u);
});

const scripts = path.resolve(import.meta.dirname, "../../../.agents/skills/_shared/scripts");
const team = ".agents/config/example.json";
const local = ".agents/config/example.local.json";
const keys = ["review.profiles", "review.timeout"];
const request = {skill: "example", operation: "run", keys};
const marker = "PRIVATE_78_DO_NOT_PRINT";
const special = "space ' $HOME $(touch unexpected) *\nsecond line\n";

function readerFixture(mode = "optional") {
    const declaration = install("example", mode);
    declaration.files[0].operations.publish = "optional";
    write("example/consumer.json", declaration);
    mkdirSync(path.join(root, "_shared/scripts"), {recursive: true});
    write("example/scripts/validate.mjs", `
        export function settings(file, operation) {
            return {
                fields: {
                    "review.profiles": {accept: Array.isArray, default: []},
                    "review.timeout": {accept: Number.isInteger, argument: true, default: 10},
                    "label": {accept: value => typeof value === "string", required: operation === "publish"},
                    "flag": {accept: value => typeof value === "boolean"},
                    "definition": {accept: value => value === null || typeof value === "object"},
                    "extra": {accept: value => { if (typeof value !== "string") throw Error(JSON.stringify(value)); return true; }},
                },
                validate: values => values.flag && !values.label ? "label" : undefined
            };
        }
    `);
    for (const script of ["consumer-config.mjs", "repo-root.mjs", "is-main-module.mjs"]) {
        copyFileSync(path.join(scripts, script), path.join(root, "_shared/scripts", script));
    }
    mkdirSync(path.join(root, "project"));
    return options => readConsumerConfig({...request, directory: path.join(root, "project"), ...options}, root);
}

it("resolves each key from argument, local, project or default and restores inheritance on omission", async () => {
    const read = readerFixture();
    expect(await read()).toEqual({
        values: {"review.profiles": [], "review.timeout": 10},
        sources: {"review.profiles": "default", "review.timeout": "default"},
    });
    write("project/" + team, {review: {profiles: ["a", "b"], timeout: 20}, definition: {a: 1, b: 2}});
    expect((await read()).values["review.timeout"]).toBe(20);
    write("project/" + local, {review: {profiles: ["new"]}, definition: {a: 2}, extra: "new field"});
    expect(await read({keys: [...keys, "definition", "extra"]})).toEqual({
        values: {"review.profiles": ["new"], "review.timeout": 20, definition: {a: 2}, extra: "new field"},
        sources: {"review.profiles": path.join(root, "project", local), "review.timeout": path.join(root, "project", team),
            definition: path.join(root, "project", local), extra: path.join(root, "project", local)},
    });
    write("project/" + local, {review: {timeout: 30}});
    expect((await read()).values).toEqual({"review.profiles": ["a", "b"], "review.timeout": 30});
    const result = await read({args: {"review.timeout": 40}});
    expect(result.values["review.timeout"]).toBe(40);
    expect(result.sources["review.timeout"]).toBe("argument");
    await expect(read({args: {"review.profiles": []}})).rejects.toMatchObject({code: "INVALID_ARGUMENT"});
});

it("keeps explicit empty values and checks dependencies only after selection", async () => {
    const read = readerFixture();
    const options = {keys: [...keys, "definition", "label", "flag"]};
    write("project/" + local, {review: {profiles: [], timeout: 0}, definition: null, label: "", flag: false});
    expect((await read(options)).values).toEqual({
        "review.profiles": [], "review.timeout": 0, definition: null, label: "", flag: false,
    });
    write("project/" + team, {flag: true});
    write("project/" + local, {label: "ok"});
    expect((await read(options)).values.flag).toBe(true);
    expect((await read({keys: ["flag"]})).values).toEqual({flag: true});
    write("project/" + local, {});
    await expect(read({keys: ["flag"]})).rejects.toMatchObject({code: "INVALID_COMBINATION", field: "label"});
});

it("requires a declared mandatory file even with a partial argument and accepts a local file alone", async () => {
    const read = readerFixture("required");
    const options = {keys: ["review.timeout"], args: {"review.timeout": 7}};
    await expect(read(options)).rejects.toMatchObject({code: "MISSING_FILE"});
    write("project/" + local, {review: {timeout: 3}});
    expect((await read(options)).values["review.timeout"]).toBe(7);
});

it("separates missing fields from syntax errors and allows a private file alone", async () => {
    const read = readerFixture();
    const options = {operation: "publish", keys: ["label"]};
    await expect(read(options)).rejects.toMatchObject({code: "MISSING_FIELD", field: "label"});
    write("project/" + local, {label: "ok"});
    expect((await read(options)).values.label).toBe("ok");
    write("project/" + team, "{");
    await expect(read(options)).rejects.toMatchObject({code: "INVALID_JSON"});
});

it.each([team, local])("validates the full %s structure even for masked values", async name => {
    const read = readerFixture();
    write("project/" + name, {review: {timeout: "invalid"}});
    await expect(read({args: {"review.timeout": 1}})).rejects.toMatchObject({code: "INVALID_VALUE", field: "review.timeout"});
    write("project/" + name, {review: {[marker]: marker}});
    await expect(read()).rejects.toMatchObject({code: "UNKNOWN_FIELD", field: "review"});
    write("project/" + name, {review: null});
    await expect(read()).rejects.toMatchObject({code: "INVALID_SECTION"});
    write("project/" + name, {extra: {marker}});
    await expect(read()).rejects.not.toThrow(marker);
});

it("reads only the selected file declared by the skill", async () => {
    const read = readerFixture();
    write("project/" + local, "{");
    write("project/" + team, "{");
    write("project/custom file.json", {review: {timeout: 45}});
    write("project/custom file.local.json", "{");
    const result = await read({filePath: "custom file.json"});
    expect(result.sources["review.timeout"]).toBe(path.join(root, "project/custom file.json"));
    expect(result.values["review.timeout"]).toBe(45);
    for (const file of ["other.json", "_shared.json"]) {
        await expect(read({file})).rejects.toMatchObject({code: "UNDECLARED_FILE"});
    }
});

it("rejects links to files and directories outside the project", async () => {
    const read = readerFixture();
    write("outside/example.json", {review: {timeout: 1}});
    symlinkSync(path.join(root, "outside"), path.join(root, "project/.agents"));
    await expect(read()).rejects.toMatchObject({code: "INVALID_PATH"});
    symlinkSync(path.join(root, "outside/example.json"), path.join(root, "project/link.json"));
    await expect(read({filePath: "link.json"})).rejects.toMatchObject({code: "INVALID_PATH"});
});

function bash(cwd, input) {
    return spawnSync("bash", ["-c", 'result=$(node "$1") || exit $?; printf "%s" "$result"', "bash",
        path.join(root, "_shared/scripts/consumer-config.mjs")], {cwd, input: JSON.stringify(input), encoding: "utf8"});
}

it("shares one installation across repositories and honors an explicit non-Git subproject", async () => {
    const read = readerFixture();
    for (const [index, repo] of ["first repo", "second repo"].entries()) {
        const directory = path.join(root, repo);
        const nested = path.join(directory, "child with spaces");
        mkdirSync(nested, {recursive: true});
        execFileSync("git", ["init", "-q"], {cwd: directory});
        write(repo + "/.gitignore", ".agents/config/*.local.json\n");
        write(repo + "/" + local, {label: special, review: {timeout: index}});
        write(repo + "/.agents/config/other.json", marker);
        write(repo + "/.agents/config/_shared.json", marker);
        write(repo + "/child with spaces/" + team, {label: "subproject", review: {timeout: 99}});
        const query = {...request, keys: ["label", "review.timeout"]};
        const output = bash(nested, query);
        expect(output.stderr).toBe("");
        expect(output.status).toBe(0);
        const expected = await read({...query, directory});
        expect(expected.values).toEqual({label: special, "review.timeout": index});
        expect(JSON.parse(output.stdout)).toEqual(expected);
        const explicit = {...query, directory: nested};
        const subproject = await read(explicit);
        expect(subproject.values.label).toBe("subproject");
        expect(JSON.parse(bash(nested, explicit).stdout)).toEqual(subproject);
    }
});

it("refuses visible and tracked private files before parsing and redacts malformed ignored data", async () => {
    const read = readerFixture();
    const cwd = path.join(root, "project");
    execFileSync("git", ["init", "-q"], {cwd});
    write("project/" + local, '{"label":"' + marker);
    async function failure(code) {
        const output = bash(cwd, request);
        expect(output.status).toBe(2);
        expect(output.stdout).toBe("");
        expect(output.stderr).not.toContain(marker);
        const diagnostic = JSON.parse(output.stderr);
        expect(diagnostic).toMatchObject({code, procedure: "example.run", file: path.join(cwd, local), field: "$"});
        await expect(read()).rejects.toMatchObject(diagnostic);
    }
    await failure("UNSAFE_LOCAL");
    write("project/.gitignore", ".agents/config/*.local.json\n");
    await failure("INVALID_JSON");
    execFileSync("git", ["add", "-f", "--", local], {cwd});
    await failure("UNSAFE_LOCAL");
});
