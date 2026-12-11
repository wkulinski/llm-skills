#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "../../../.agents/skills/_shared/scripts/file-process.mjs";
import {isMainModule} from "../../../.agents/skills/_shared/scripts/is-main-module.mjs";
import {createEvaluationFixture, writeEvaluationFiles} from "../../helpers/evaluation-fixture.mjs";

const directory = import.meta.dirname;
const hash = value => crypto.createHash("sha256").update(value).digest("hex");

/** Prepare real working trees; never expose the decision oracle to the agent. */
export function prepareEvaluation({output, skillsRoot, caseId}) {
    const fixtures = JSON.parse(fs.readFileSync(path.join(directory, "cases.json"), "utf8"));
    const selected = fixtures.cases.filter(fixture => !caseId || fixture.id === caseId);
    if (selected.length === 0) { throw new Error(`Unknown case: ${caseId}`); }
    const destination = path.resolve(output);
    fs.mkdirSync(path.dirname(destination), {recursive: true});
    fs.mkdirSync(destination); // Existing runs and their evidence are never overwritten.
    const methodFiles = Object.fromEntries([
        "code-implement/SKILL.md", "review-quick/SKILL.md", "code-review/SKILL.md",
        "code-review/references/review-checklists.md", "module-atlas-sync/SKILL.md", "context-refresh/SKILL.md",
        "_shared/references/reuse-policy.md", "code-slop-trawl/SKILL.md",
    ].map(name => {
        const target = path.join(skillsRoot, name);
        return [name, fs.existsSync(target) ? hash(fs.readFileSync(target)) : null];
    }));
    const manifest = {cases: []};
    for (const fixture of selected) {
        const root = path.join(destination, fixture.id);
        const task = `Use $${fixture.skill} at .agents/skills/${fixture.skill}/SKILL.md.\n\n${fixture.task}\n`
            + (fixture.requirements ? `\nWymagania ocenianej zmiany:\n${fixture.requirements}\n` : "");
        const files = {...fixtures.common_files, ...fixture.files,
            "tests/behavior.test.mjs": fixture.check, "task.md": task};
        createEvaluationFixture({root, skillsRoot, files});
        execFileSync("git", ["add", "--", "."], {cwd: root});
        execFileSync("git", ["-c", "user.name=Evaluation", "-c", "user.email=evaluation@example.invalid",
            "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "Evaluation baseline"], {cwd: root});
        // Review cases start with a dirty implementation and previously committed counterparts.
        writeEvaluationFiles(root, fixture.changes ?? {});
        manifest.cases.push({id: fixture.id, root, skill: fixture.skill,
            baseline_head: String(execFileSync("git", ["rev-parse", "HEAD"], {cwd: root, encoding: "utf8"})).trim(),
            task_sha256: hash(task),
            source_sha256: hash(JSON.stringify({...fixtures.common_files, ...fixture.files})),
            changes_sha256: hash(JSON.stringify(fixture.changes ?? {})),
            method_sha256: hash(JSON.stringify(methodFiles)), method_files: methodFiles,
            baseline_files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, hash(content)]))});
    }
    fs.writeFileSync(path.join(destination, "run.json"), JSON.stringify(manifest, null, 2) + "\n");
    return manifest;
}

function main(argv) {
    if (argv.length === 0 || argv.includes("--help")) {
        process.stdout.write("Usage: prepare.mjs --output <new-directory> --skills-root <skills-snapshot> [--case <id>]\nPrepares isolated implementation or review cases; does not invoke models or grade results.\n");
        return;
    }
    const options = {};
    for (let index = 0; index < argv.length; index += 2) {
        if (!["--output", "--skills-root", "--case"].includes(argv[index]) || !argv[index + 1]) {
            throw new Error("Expected --output, --skills-root or --case followed by a value.");
        }
        options[argv[index]] = argv[index + 1];
    }
    if (!options["--output"] || !options["--skills-root"]) { throw new Error("--output and --skills-root are required."); }
    const result = prepareEvaluation({output: options["--output"], skillsRoot: path.resolve(options["--skills-root"]), caseId: options["--case"]});
    process.stdout.write(`${path.join(path.resolve(options["--output"]), "run.json")} (${result.cases.length} cases)\n`);
}

if (isMainModule(import.meta.url)) {
    try { main(process.argv.slice(2)); } catch (error) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    }
}
