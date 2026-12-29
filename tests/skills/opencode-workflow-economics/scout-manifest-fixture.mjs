import {writeSharedSettings} from "../../helpers/shared-settings.mjs";
import {execFileSync} from "node:child_process";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import {join, resolve} from "node:path";
import {expect} from "vitest";
import {verifyContextManifest} from "../../../.agents/skills/_shared/scripts/context-manifest.mjs";

export async function checkScoutManifest(generate) {
    const root = mkdtempSync(join(os.tmpdir(), "scout-benchmark-"));
    try {
        const fixtureRoot = resolve(import.meta.dirname, "../../../docs/benchmark/fixtures/context-scout-live");
        const outputDir = join(root, "output");
        const repoDir = join(root, "repo");
        mkdirSync(outputDir);
        mkdirSync(repoDir);
        const git = (...args) => execFileSync("git", args, {cwd: repoDir, encoding: "utf8"}).trim();
        git("init", "--quiet");
        git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base", "--allow-empty");
        writeSharedSettings(repoDir, {project: {stackProfile: "php-symfony-postgres", standards: {cqrsMonolith: true}}});
        const file = await generate({fixtureRoot, outputDir, repoDir, variants: []});
        const manifest = JSON.parse(readFileSync(file, "utf8"));
        expect(manifest).toMatchObject({
            version: 2, role: "primary", head: git("rev-parse", "HEAD"), stack_profile: "php-symfony-postgres",
            active_overrides: ["cqrsMonolith"], sources: [{path: "AGENTS.md", status: "omitted"}],
        });
        expect(verifyContextManifest(manifest, repoDir).valid).toBe(true);
    } finally { rmSync(root, {recursive: true, force: true}); }
}
