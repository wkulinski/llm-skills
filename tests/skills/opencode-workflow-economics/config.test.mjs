import {startInspectServer} from "./inspect-server.mjs";
import {writeSharedSettings} from "../../helpers/shared-settings.mjs";
import {execFile} from "node:child_process";
import {readFile, rm, writeFile} from "node:fs/promises";
import {mkdtempSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {promisify} from "node:util";
import {afterEach, describe, expect, it} from "vitest";

import {
    DEFAULT_CONFIG,
    loadConfig,
} from "../../../.agents/skills/opencode-workflow-economics/scripts/lib/config.mjs";
import {buildMethodologyManifest} from "../../../.agents/skills/opencode-workflow-economics/scripts/lib/methodology.mjs";

const execFileAsync = promisify(execFile);
const CLI = path.resolve(".agents/skills/opencode-workflow-economics/scripts/owe.mjs");
const TEMPLATE = path.resolve(".agents/skills/opencode-workflow-economics/templates/opencode-workflow-economics.dist.json");
const temporaryRoots = [];

afterEach(async () => {
    await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {recursive: true, force: true})));
});

describe("OWE configuration", () => {
    it("uses the consumer cache setting for default report navigation despite inherited CACHE_PATH", async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), "owe-project-cache-"));
        temporaryRoots.push(root);
        writeSharedSettings(root, {paths: {cache: "custom-cache"}});
        const env = {...process.env, CACHE_PATH: "/another-project/cache"};
        env.OWC_PATH = "/another-project/reports";
        let error;
        try {
            await execFileAsync(process.execPath, [CLI, "brief", "--directory", root], {encoding: "utf8", env});
        } catch (caught) { error = caught; }
        expect(error?.stderr).toContain(path.join(root, "custom-cache/owc/report.json"));
        expect(error?.stderr).not.toContain("/another-project/cache");
    });

    it("keeps only user-facing fields in the config template", async () => {
        const template = JSON.parse(await readFile(TEMPLATE, "utf8"));

        expect(Object.keys(template)).toEqual([
            "version",
            "opencode",
            "collection",
            "privacy",
            "tool_mappings",
            "hybrid_families",
        ]);
        expect(template.tool_mappings).toEqual({});
        expect(template).not.toHaveProperty("shell_rules");
        expect(template).not.toHaveProperty("diagnostics");
        expect(template).not.toHaveProperty("reporting");
    });

    it("exposes the OWE timeout defaults in the generated configuration", async () => {
        const config = await loadConfig(TEMPLATE);

        expect(config.opencode.request_timeout_ms).toBe(120000);
        expect(config.opencode.startup_timeout_ms).toBe(30000);
        expect(config.opencode.readiness_probe_timeout_ms).toBe(2000);
        expect(config.opencode.request_retry_count).toBe(2);
    });

    it("initializes the minimal user configuration", async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), "owe-config-init-"));
        temporaryRoots.push(root);

        await execFileAsync(process.execPath, [CLI, "init", "--directory", root], {encoding: "utf8"});

        const generated = JSON.parse(await readFile(path.join(root, ".agents/config/opencode-workflow-economics.json"), "utf8"));
        const template = JSON.parse(await readFile(TEMPLATE, "utf8"));
        expect(generated).toEqual(template);
    });

    it("uses independent copies of internal defaults with project overrides", async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), "owe-settings-"));
        temporaryRoots.push(root);
        const configPath = path.join(root, "config.json");
        await writeFile(configPath, JSON.stringify({
            collection: {content_mode: "metadata", max_sessions: 7},
            privacy: {include_titles: true},
            tool_mappings: {custom_read: "read"},
        }));
        const config = await loadConfig(configPath);
        for (const key of ["shell_rules", "diagnostics", "reporting"]) {
            expect(config[key]).not.toBe(DEFAULT_CONFIG[key]);
        }
        expect(readProperty(readProperty(config, "collection"), "content_mode")).toBe("metadata");
        expect(readProperty(readProperty(config, "collection"), "max_sessions")).toBe(7);
        expect(readProperty(readProperty(config, "privacy"), "include_titles")).toBe(true);
        expect(readProperty(readProperty(config, "tool_mappings"), "custom_read")).toBe("read");
        expect(readProperty(config, "shell_rules")).toEqual(readProperty(DEFAULT_CONFIG, "shell_rules"));
        expect(readProperty(config, "diagnostics")).toEqual(readProperty(DEFAULT_CONFIG, "diagnostics"));
        expect(readProperty(config, "reporting")).toEqual(readProperty(DEFAULT_CONFIG, "reporting"));
        const manifest = buildMethodologyManifest(config);
        expect(manifest.effective_thresholds).toEqual(buildMethodologyManifest(DEFAULT_CONFIG).effective_thresholds);
        expect(readProperty(readProperty(readProperty(manifest, "effective_parameters"), "collection"), "content_mode")).toBe("metadata");
    });

    it.each(["shell_rules", "diagnostics", "reporting"])("rejects %s before reading a report", async key => {
        const root = mkdtempSync(path.join(os.tmpdir(), "owe-invalid-"));
        temporaryRoots.push(root);
        const configPath = path.join(root, "config.json");
        await writeFile(configPath, JSON.stringify({[key]: "private-marker"}));
        await expect(loadConfig(configPath)).rejects.toMatchObject({diagnostic: {code: "UNKNOWN_FIELD"}});
        await expect(execFileAsync(process.execPath, [
            CLI, "brief", "--directory", root, "--config", configPath,
        ])).rejects.toMatchObject({stderr: expect.stringMatching(/UNKNOWN_FIELD/)});
    });
});

function readProperty(object, key) {
    return object[key];
}

it("prices and filters the selected project's session across init, local and independent explicit files", async () => {
    const server = await startInspectServer([{
        info: {role: "assistant", providerID: "example", modelID: "provider-model", time: {created: 1}},
        parts: [{type: "step-start"}, {type: "step-finish", reason: "stop",
            tokens: {input: 100, output: 0, cache: {read: 0, write: 0}}}],
    }]);
    const cwd = mkdtempSync(path.join(os.tmpdir(), "owe-outside-"));
    const root = mkdtempSync(path.join(os.tmpdir(), "owe-consumer-"));
    temporaryRoots.push(cwd, root);
    const stem = path.join(root, ".agents/config/opencode-workflow-economics");
    const config = stem + ".json";
    const pricing = stem + ".pricing.json";
    const cli = (...args) => execFileAsync(process.execPath, [CLI, ...args], {cwd});
    const save = (file, data) => writeFile(file, JSON.stringify(data));
    const directory = ["--directory", root];
    const report = async (location, ...args) => {
        await cli("prepare", "--session", "inspect-session", "--server", "existing", ...args);
        const data = JSON.parse(await readFile(path.join(location, "report.json")));
        return [data.roots[0].title, String(data.summary.total_cost.value_nano)];
    };
    try {
        await cli("init", ...directory);
        const settings = JSON.parse(await readFile(config));
        const prices = JSON.parse(await readFile(pricing));
        const priced = input => {
            const copy = structuredClone(prices);
            copy.models["example/provider-model"].prices_per_million.input = input;
            return copy;
        };
        settings.opencode.base_url = server.url;
        settings.privacy.include_titles = true;
        settings.reportsPath = "team";
        await save(config, settings);
        await save(pricing, priced("1"));
        await writeFile(path.join(root, ".agents/config/slack.json"), "{");
        expect(await report(path.join(root, "team"), ...directory)).toEqual(["fixture-title", "100000"]);
        await save(stem + ".local.json", {reportsPath: "moved", privacy: {include_titles: true}});
        await save(stem + ".pricing.local.json", {models: priced("1").models});
        expect(await report(path.join(root, "moved"), ...directory)).toEqual(["fixture-title", "100000"]);
        const local = {privacy: {include_titles: false}, reportsPath: "local"};
        const rates = {metadata: {source: "private-rate-fixture"}, models: priced("2").models};
        await save(stem + ".local.json", local);
        await save(stem + ".pricing.local.json", rates);
        await cli("init", ...directory);
        expect(JSON.parse(await readFile(config))).toEqual(settings);
        expect(JSON.parse(await readFile(pricing))).toEqual(priced("1"));
        expect(await report(path.join(root, "local"), ...directory)).toEqual([null, "200000"]);
        expect(await readFile(path.join(root, "local/report.json"), "utf8")).not.toContain("private-rate-fixture");
        for (const [dir, rate, visible] of [[cwd, "3", false], [root, "4", true]]) {
            await save(path.join(dir, "custom.json"), {opencode: settings.opencode,
                reportsPath: "custom", privacy: {include_titles: visible}});
            await save(path.join(dir, "prices.json"), priced(rate));
        }
        const custom = ["--config", "custom.json"];
        const pricesArg = ["--pricing", "prices.json"];
        expect(await report(path.join(root, "custom"), ...directory, ...custom)).toEqual(["fixture-title", "200000"]);
        expect(await report(path.join(root, "local"), ...directory, ...pricesArg)).toEqual([null, "400000"]);
        expect(await report(path.join(root, "override"), ...directory, ...custom, ...pricesArg,
            "--analysis-dir", "override")).toEqual(["fixture-title", "400000"]);
        expect(await report(path.join(cwd, "custom"), ...custom, ...pricesArg)).toEqual([null, "300000"]);
        await cli("init", ...directory, "--force");
        expect(JSON.parse(await readFile(config))).toEqual(JSON.parse(await readFile(TEMPLATE)));
        expect(JSON.parse(await readFile(pricing))).toEqual(prices);
        expect(JSON.parse(await readFile(stem + ".local.json"))).toEqual(local);
        expect(JSON.parse(await readFile(stem + ".pricing.local.json"))).toEqual(rates);
    } finally {
        await server.close();
    }
}, 15000);
