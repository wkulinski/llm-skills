import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";
import {installerInputs, qualifyInstaller} from "../../../.agents/skills/_shared/scripts/multienv/installers.mjs";
import {composerReady, qualifyComposer, qualifyYarn, yarnInputs} from "../../../.agents/skills/multienv/scripts/installers.mjs";

const roots = [];
const write = (root, relative, value) => {
    mkdirSync(path.dirname(path.join(root, relative)), {recursive: true});
    writeFileSync(path.join(root, relative), typeof value === "string" ? value : JSON.stringify(value));
};
const definitions = {
    composer: {service: "app", args: ["composer", "install", "--no-scripts"]},
    yarn: {service: "node", args: ["yarn", "install", "--immutable"]},
};
function fixture() {
    const root = mkdtempSync(path.join(tmpdir(), "multienv-installers-")); roots.push(root);
    write(root, "composer.json", {}); write(root, "composer.lock", {packages: []});
    write(root, "package.json", {}); write(root, "yarn.lock", "lock"); write(root, ".yarnrc.yml", "nodeLinker: node-modules\n");
    const configuration = normalizeConfiguration({version: 2, namespace: "example", git: {baseRef: "origin/main"}, installers: definitions});
    const evidence = configuration.commands.find(command => command.id === "yarn").evidence;
    return {root, evidence, runtime: {environment: {}}};
}
afterEach(() => roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true})));

describe("standard installer input and qualification owner", () => {
    it("discovers encoded file dependencies from the executing root, including absent manifests", () => {
        const f = fixture(), other = fixture();
        write(f.root, "package.json", {dependencies: {local: "file:vendor/acme/one", patched: "patch:thing@file%3Avendor/acme/two%23locator#~/.yarn/patches/two.patch"}});
        const paths = installerInputs(f.root, f.evidence).map(input => input.path);
        expect(paths).toEqual(expect.arrayContaining(["composer.lock", "vendor/acme/one/package.json", "vendor/acme/two/package.json"]));
        expect(paths.filter(relative => relative === "composer.lock")).toHaveLength(1);
        expect(installerInputs(other.root, other.evidence).map(input => input.path)).not.toContain("vendor/acme/one/package.json");
        expect(qualifyYarn(f)).toBe(false);
        write(f.root, "vendor/acme/one/package.json", {}); write(f.root, "vendor/acme/two/package.json", {});
        const checked = yarnInputs(f);
        expect(checked.manifest.dependencies.local).toBe("file:vendor/acme/one");
        expect(checked.paths).toBeInstanceOf(Set);
        expect(checked.paths.has("vendor/acme/two/package.json")).toBe(true);
        expect(qualifyYarn(f)).toBe(true);
    });

    it.each(["portal:vendor/acme", "link:vendor/acme", "exec:./build", "file:../outside", "file:vendor/../../outside", "file:/tmp/package", "file:vendor/%invalid"])
    ("refuses unsupported or unsafe local specification %s without emitting an escaping input", spec => {
        const f = fixture(); write(f.root, "package.json", {dependencies: {local: spec}});
        expect(qualifyYarn(f)).toBe(false);
        expect(installerInputs(f.root, f.evidence).every(input => !input.path.includes(".."))).toBe(true);
    });

    it.each([
        [{workspaces: []}, "nodeLinker: node-modules\n"],
        [{scripts: {postinstall: "do-stuff"}}, "nodeLinker: node-modules\n"],
        [{}, "nodeLinker: pnp\n"], [{}, "nodeLinker: node-modules\nplugins: []\n"],
        [{}, "nodeLinker: node-modules\nyarnPath: local.cjs\n"],
    ])("preserves conservative Yarn qualification %#", (manifest, yarnrc) => {
        const f = fixture(); write(f.root, "package.json", manifest); write(f.root, ".yarnrc.yml", yarnrc);
        expect(qualifyYarn(f)).toBe(false);
    });

    it("tracks local resolutions even when they override a declared dependency", () => {
        const f = fixture();
        write(f.root, "package.json", {dependencies: {lib: "1"}, resolutions: {lib: "file:vendor/lib"}});
        expect(qualifyYarn(f)).toBe(false);
        write(f.root, "vendor/lib/package.json", {});
        expect([...yarnInputs(f).paths]).toEqual(expect.arrayContaining(["vendor/lib/package.json", "composer.lock"]));
    });

    it("refuses symlinked local package ancestors", () => {
        const f = fixture(), other = fixture();
        write(other.root, "local/package.json", {});
        write(f.root, "package.json", {dependencies: {local: "file:vendor/acme"}});
        mkdirSync(path.join(f.root, "vendor")); symlinkSync(path.join(other.root, "local"), path.join(f.root, "vendor/acme"));
        expect(qualifyYarn(f)).toBe(false);
    });

    it.each([{config: {"classmap-authoritative": true}}, {config: {"optimize-autoloader": true}},
        {autoload: {classmap: ["src"]}}, {"autoload-dev": {classmap: ["tests"]}}, {repositories: [{type: "path", url: "packages/*"}]}])
    ("preserves conservative Composer qualification %#", manifest => {
        const f = fixture(); write(f.root, "composer.json", manifest);
        expect(qualifyComposer(f)).toBe(false);
    });

    it("checks runtime environment, supported argv and Symfony runtime results in the restored root", () => {
        const f = fixture(), restored = fixture();
        expect(qualifyComposer(f)).toBe(true);
        expect(qualifyComposer({...f, runtime: {environment: {COMPOSER: "other.json"}}})).toBe(false);
        expect(qualifyComposer({...f, runtime: {environment: {COMPOSER_NO_DEV: "unknown"}}})).toBe(false);
        expect(qualifyInstaller("yarn", f, ["yarn", "install", "--cwd", "elsewhere"])).toBe(false);
        expect(qualifyInstaller("composer", f, ["composer", "install"])).toBe(false);
        write(f.root, "composer.lock", {packages: [{name: "symfony/runtime"}]});
        write(restored.root, "vendor/autoload.php", "autoload"); write(restored.root, "vendor/composer/installed.json", "installed");
        expect(composerReady({root: restored.root, worktree: f.root})).toBe(false);
        write(f.root, "composer.lock", {"packages-dev": [{name: "symfony/runtime"}]});
        expect(composerReady({root: restored.root, worktree: f.root, runtime: {environment: {COMPOSER_NO_DEV: "1"}}})).toBe(true);
        expect(composerReady({root: restored.root, worktree: f.root})).toBe(false);
        write(restored.root, "vendor/autoload_runtime.php", "runtime");
        expect(composerReady({root: restored.root, worktree: f.root})).toBe(true);
        rmSync(path.join(restored.root, "vendor/composer/installed.json"));
        expect(composerReady({root: restored.root, worktree: f.root})).toBe(false);
    });
});
