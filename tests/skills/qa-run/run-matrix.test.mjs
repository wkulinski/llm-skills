import {writeSharedSettings} from "../../helpers/shared-settings.mjs";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {pathToFileURL} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

import {parseConfig as parseConfigFromNormalizer} from "../../../.agents/skills/qa-run/scripts/run-matrix/config/normalizer.mjs";
import {detectActiveSections} from "../../../.agents/skills/qa-run/scripts/run-matrix/patterns/section-activation.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const runnerPath = path.join(repoRoot, ".agents/skills/qa-run/scripts/run-matrix.mjs");
const runnerModule = await import(pathToFileURL(runnerPath).href);
const {parseConfig} = runnerModule;
const tempRoots = [];

afterEach(() => {
    while (tempRoots.length > 0) {
        const tempRoot = tempRoots.pop();
        rmSync(tempRoot, {force: true, recursive: true});
    }
});

describe("matrix dry run", () => {
    const matrix = ".agents/config/qa-run.matrix.json";
    const php = "src/Order.php";
    const section = (pattern, commands) => ({
        patterns: [pattern], commands, runOn: ["full"], requiresFinalFullPass: false,
    });

    function example() {
        return {
            patternSets: {"project-php-checks": ["@php-safe"]},
            sectionOrder: ["QA_CONFIG_CHANGED", "PHP_CHANGED", "JS_TS_CHANGED"],
            sections: {
                QA_CONFIG_CHANGED: section(matrix, ["node runner.mjs --dry-run"]),
                PHP_CHANGED: section("@project-php-checks", [{cmd: "vendor/bin/phpstan analyse"}, "vendor/bin/phpunit"]),
                JS_TS_CHANGED: section("@js-ts-safe", ["npm test"]),
            },
        };
    }

    function preview(config, files) {
        const result = runMatrix(config, ["--dry-run", "--json", ...files.flatMap(file => ["--file", file])]);
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(result.stdout);
    }

    it.each([
        [[matrix], ["QA_CONFIG_CHANGED"]],
        [[php], ["PHP_CHANGED"]],
        [["assets/app.ts"], ["JS_TS_CHANGED"]],
        [[matrix, php, "app.js"], ["QA_CONFIG_CHANGED", "PHP_CHANGED", "JS_TS_CHANGED"]],
        [["README.md"], []],
    ])("selects only the requested full-run sections for %j", (files, expected) => {
        const config = example();
        const report = preview(config, files);
        expect(report.sections.map(({name}) => name)).toEqual(expected);
        expect(report.commandCount).toBe(expected.flatMap(name => config.sections[name].commands).length);
        expect(report.executed).toBe(0);
    });

    it("respects explicit matrix triggers and exposes removal of a required command", () => {
        const config = example();
        config.patternSets["project-php-checks"].push(matrix);
        expect(preview(config, [matrix]).sections.map(({name}) => name)).toEqual(["QA_CONFIG_CHANGED", "PHP_CHANGED"]);
        const [before] = preview(config, [php]).sections;
        expect(before.reason).toEqual({file: php, pattern: "**/*.php"});
        expect(before.commands).toContain("vendor/bin/phpstan analyse");
        config.sections.PHP_CHANGED.commands.shift();
        expect(preview(config, [php]).sections[0].commands).toEqual(["vendor/bin/phpunit"]);
    });

    it("never initializes a matrix, executes commands or writes QA state", () => {
        const {root, matrix: configPath, run} = matrixConsumer();
        expect(run("--dry-run").status).toBe(2);
        expect(existsSync(configPath)).toBe(false);
        mkdirSync(path.dirname(configPath), {recursive: true});
        const config = example();
        config.sectionOrder.push("ALWAYS_FULL", "ALWAYS_ON_RERUN");
        config.sections.ALWAYS_FULL = section("*", ["touch executed"]);
        config.sections.ALWAYS_ON_RERUN = {...section("*", ["touch rerun"]), runOn: ["rerun"]};
        writeFileSync(configPath, JSON.stringify(config));
        const validation = run("--dry-run");
        expect(validation.status).toBe(0);
        expect(validation.stdout).toContain("Selected 0 command(s). QA not executed.");
        const result = run("--dry-run", "--file", matrix, "--json");
        expect(JSON.parse(result.stdout).sections.map(({name}) => name)).toEqual(["QA_CONFIG_CHANGED", "ALWAYS_FULL"]);
        expect(run("--dry-run", "--snapshot-write", "snapshot.json").status).toBe(2);
        for (const file of ["executed", "rerun", "snapshot.json", "var"]) {
            expect(existsSync(path.join(root, file))).toBe(false);
        }
    });

    it("rejects repeated section names without changing normal QA ordering", () => {
        const config = example();
        config.sectionOrder.push(" PHP_CHANGED ");
        const result = runMatrix(config, ["--dry-run", "--json"]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("sectionOrder[3]");
        expect(result.stderr).toContain("PHP_CHANGED");
        expect(parseTestConfig(config).sectionOrder).toEqual(example().sectionOrder);
    });

    it("rejects an empty runOn even when the section does not match the preview", () => {
        const config = example();
        config.sections.PHP_CHANGED.runOn = [];
        const result = runMatrix(config, ["--dry-run", "--file", matrix]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("sections.PHP_CHANGED.runOn");
        expect(parseTestConfig(config).sections.PHP_CHANGED.runOn).toEqual([]);
        config.sections.PHP_CHANGED.runOn = ["rerun"];
        expect(preview(config, [php]).commandCount).toBe(0);
    });

    it.each([
        [{}, "requires runner"],
        [{runner: "missing", report: "report.json", format: "vitest-json"}, "unknown targetedTests runner: missing"],
    ])("locates testRetry errors at the original command index: %j", (testRetry, reason) => {
        const config = example();
        config.sections.PHP_CHANGED.commands = ["", {cmd: "test", testRetry}];
        const result = runMatrix(config, ["--dry-run"]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("sections.PHP_CHANGED.commands[1].testRetry");
        expect(result.stderr).toContain(reason);
    });

    it.each([
        [{sections: []}, "sections"],
        [{sectionOrder: ["PHP"], sections: {PHP: section("@missing", [])}}, "sections.PHP.patterns"],
        [{...example(), patternSets: {a: ["@b"], b: ["@a"]}}, "@a -> @b -> @a"],
    ])("locates invalid configuration without selecting files: %j", (config, location) => {
        const result = runMatrix(config, ["--dry-run"]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(location);
    });
});

describe("run-matrix output contract", () => {
    it("keeps parseConfig re-exported from the CLI entrypoint", () => {
        expect(runnerModule).toHaveProperty("parseConfig", parseConfigFromNormalizer);
    });

    it("stores successful command output in artifacts and reports a compact pass summary", () => {
        const result = runMatrix({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: ["node -e \"console.log(Buffer.from('ZnVsbCBvdXRwdXQgc3RheXMgaW4gbG9n', 'base64').toString())\""],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain("PASS [ALWAYS_FULL]");
        expect(result.stdout).not.toContain("full output stays in log");

        const summary = readSummary(result);
        expect(summary.status).toBe("PASS");
        expect(summary.commands).toHaveLength(1);
        expect(summary.commands[0].status).toBe("PASS");

        const stdoutLog = readArtifact(summary.commands[0].stdoutLog);
        expect(stdoutLog).toContain("full output stays in log");

        const summaryText = readArtifact(`${summary.artifactsDir}/summary.txt`);
        expect(summaryText).toContain("QA: PASS");
        expect(summaryText).toContain("Mode: full");
        expect(summaryText).toContain("Commands: 1 total / 1 executed / 0 cached");
        expect(summaryText).toContain("Failures: none");
    });

    it("reports only the configured generic failure tail while keeping full logs", () => {
        const result = runMatrix({
            outputDefaults: {
                ...outputDefaults(),
                failTailLines: 2,
            },
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: [
                        "node -e \"console.error('first error'); console.error('second error'); console.error('third error'); process.exit(7)\"",
                    ],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        });

        expect(result.status).toBe(7);
        expect(result.stderr).toContain("Failure summary:");
        expect(result.stderr).not.toContain("- first error");
        expect(result.stderr).toContain("- second error");
        expect(result.stderr).toContain("- third error");

        const summary = readSummary(result);
        expect(summary.status).toBe("FAIL");
        expect(summary.failures[0].summary).toEqual(["second error", "third error"]);

        const stderrLog = readArtifact(summary.failures[0].stderrLog);
        expect(stderrLog).toContain("first error");
        expect(stderrLog).toContain("second error");
        expect(stderrLog).toContain("third error");
    });

    it("uses command output config before section and root defaults", () => {
        const result = runMatrix({
            outputDefaults: {
                ...outputDefaults(),
                failTailLines: 10,
            },
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    output: {
                        failTailLines: 3,
                    },
                    patterns: [],
                    commands: [
                        {
                            cmd: "node -e \"console.error('root line'); console.error('section line'); console.error('command line'); process.exit(1)\"",
                            output: {
                                failTailLines: 1,
                            },
                        },
                    ],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).not.toContain("- root line");
        expect(result.stderr).not.toContain("- section line");
        expect(result.stderr).toContain("- command line");

        const summary = readSummary(result);
        expect(summary.failures[0].summary).toEqual(["command line"]);
    });

    it("keeps failure details in artifacts when output mode is silent", () => {
        const result = runMatrix({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: [
                        {
                            cmd: "node -e \"console.error(Buffer.from('c2lsZW50IGZhaWx1cmUgZGV0YWls', 'base64').toString()); process.exit(4)\"",
                            outputMode: "silent",
                        },
                    ],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        });

        expect(result.status).toBe(4);
        expect(result.stderr).not.toContain("Failure summary:");
        expect(result.stderr).not.toContain("silent failure detail");

        const summary = readSummary(result);
        expect(summary.failures[0].summary).toEqual(["silent failure detail"]);

        const stderrLog = readArtifact(summary.failures[0].stderrLog);
        expect(stderrLog).toContain("silent failure detail");
    });

    it("extracts PHPStan JSON failures even when the generic tail is small", () => {
        const phpstanJson = JSON.stringify({
            errors: [],
            files: {
                "src/Foo.php": {
                    messages: [
                        {
                            line: 42,
                            message: "Parameter #1 expects X, Y given",
                        },
                    ],
                },
            },
        });
        const result = runMatrix({
            outputDefaults: {
                ...outputDefaults(),
                failTailLines: 1,
                maxOutputBytes: 2000,
                parserInputBytes: 1000,
            },
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: [
                        {
                            cmd: `printf '%s\\n' '${phpstanJson}'; exit 1`,
                            parser: "phpstan-json",
                        },
                    ],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("src/Foo.php:42 Parameter #1 expects X, Y given");

        const summary = readSummary(result);
        expect(summary.failures[0].summary).toEqual([
            "src/Foo.php:42 Parameter #1 expects X, Y given",
        ]);
    });

    it("extracts ESLint JSON failures", () => {
        const eslintJson = JSON.stringify([
            {
                filePath: "src/foo.ts",
                messages: [
                    {
                        line: 7,
                        column: 3,
                        ruleId: "no-unused-vars",
                        message: "x is defined but never used",
                    },
                ],
            },
        ]);
        const result = runMatrix({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: [
                        {
                            cmd: `printf '%s\\n' '${eslintJson}'; exit 1`,
                            parser: "eslint-json",
                        },
                    ],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("src/foo.ts:7:3 [no-unused-vars] x is defined but never used");

        const summary = readSummary(result);
        expect(summary.failures[0].summary).toEqual([
            "src/foo.ts:7:3 [no-unused-vars] x is defined but never used",
        ]);
    });

    it("reports config notices for commands with available machine parsers", () => {
        const result = runMatrix({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL", "SKIPPED_CHANGED"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: [
                        "node -e \"console.log('ok')\" -- phpstan",
                        {
                            cmd: "node -e \"console.log('ok')\" -- eslint",
                            parser: "eslint-json",
                        },
                        {
                            cmd: "node -e \"console.log('ok')\" -- phpstan --error-format=json",
                            parser: "phpstan-json",
                        },
                    ],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
                SKIPPED_CHANGED: {
                    patterns: ["never-matched/**"],
                    commands: [
                        "node -e \"console.log('not reached')\" -- phpstan",
                    ],
                    runOn: ["rerun"],
                    requiresFinalFullPass: false,
                },
            },
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain("Config notices:");
        expect(result.stdout).toContain("NOTICE [ALWAYS_FULL] PHPStan command uses parser=generic-tail");
        expect(result.stdout).toContain("NOTICE [ALWAYS_FULL] ESLint command uses parser=eslint-json, but --format json is not visible");
        expect(result.stdout).not.toContain("NOTICE [SKIPPED_CHANGED]");

        const summary = readSummary(result);
        expect(summary.configNotices).toHaveLength(2);
        expect(summary.configNotices.map((notice) => notice.code)).toEqual([
            "machine-parser-available",
            "machine-parser-flag-not-visible",
        ]);
    });

    it("does not report config notices for commands already using supported machine output", () => {
        const result = runMatrix({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: [
                        {
                            cmd: "node -e \"console.log('ok')\" -- phpstan --error-format=json",
                            parser: "phpstan-json",
                        },
                        {
                            cmd: "node -e \"console.log('ok')\" -- eslint --format json",
                            parser: "eslint-json",
                        },
                        {
                            cmd: "node -e \"console.log('ok')\" -- eslint -f json",
                            parser: "eslint-json",
                        },
                    ],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        });

        expect(result.status).toBe(0);
        expect(result.stdout).not.toContain("Config notices:");

        const summary = readSummary(result);
        expect(summary.configNotices).toEqual([]);
    });

    it("parses the catalog's JS checks", () => {
        const matrixPath = ".agents/config/qa-run.matrix.json";
        const config = parseConfig(readFileSync(path.join(repoRoot, matrixPath), "utf-8"), matrixPath);

        expect(config.sectionOrder.length, matrixPath).toBeGreaterThan(0);
        expect(Object.keys(config.sections).sort(), matrixPath).toEqual([...config.sectionOrder].sort());
        expect(config.sectionOrder, matrixPath).toContain("JS_TS_CHANGED");
        expect(config.patternSets["project-js-ts-checks"], matrixPath).toEqual(["@js-ts-safe"]);
        expect(config.sections.JS_TS_CHANGED.patterns, matrixPath).toEqual(["@project-js-ts-checks"]);
        expect(config.sections.JS_TS_CHANGED.resolvedPatterns.patternSets, matrixPath).toEqual(expect.arrayContaining([
            "@js-ts-safe",
            "@project-js-ts-checks",
        ]));
        expect(config.sections.JS_TS_CHANGED.resolvedPatterns.patterns, matrixPath).toEqual(expect.arrayContaining([
            "**/*.mjs",
            "eslint.config.*",
            "tests/**/*.mjs",
        ]));
        expect(config.sections.JS_TS_CHANGED.commands, matrixPath).toEqual(expect.arrayContaining([
            expect.objectContaining({
                cmd: expect.stringContaining("--format json"),
                output: expect.objectContaining({
                    parser: "eslint-json",
                }),
            }),
        ]));
    });

    it.each([
        ".agents/skills/example/SKILL.md",
        ".agents/skills/_shared/references/example.md",
        ".opencode/agents/example.md",
    ])("selects contract tests for an instruction-only change: %s", (file) => {
        const config = parseConfig(readFileSync(path.join(repoRoot, ".agents/config/qa-run.matrix.json"), "utf8"), "repo matrix");
        for (const mode of ["full", "rerun"]) {
            const active = detectActiveSections([file], config, mode);
            expect(active.INSTRUCTIONS_CHANGED).toBe(true);
            expect(active.PUBLIC_DOCS_CHANGED).toBe(true);
            expect(active.JS_TS_CHANGED).toBe(false);
        }
        const commands = config.sections.INSTRUCTIONS_CHANGED.commands.map(command => command.cmd).join("\n");
        for (const test of ["skills-shared-files.test.mjs", "skill-description-contract.test.mjs", "catalog-inventory.test.mjs", "context-scout-agent-contract.test.mjs"]) {
            expect(commands).toContain(test);
        }

        // Exercise the real Git detection + CLI on an isolated repository. Stub
        // commands only: this tests selection, never recursively starts real QA.
        const raw = JSON.parse(readFileSync(path.join(repoRoot, ".agents/config/qa-run.matrix.json"), "utf8"));
        for (const section of Object.values(raw.sections)) {
            section.commands = section.commands.map(() => 'node -e "process.exit(0)"');
        }
        const {configPath, tempRoot} = writeMatrixConfig(raw);
        expect(spawnSync("git", ["init", "--quiet", tempRoot]).status).toBe(0);
        mkdirSync(path.dirname(path.join(tempRoot, file)), {recursive: true});
        writeFileSync(path.join(tempRoot, file), "# Synthetic instruction\n");
        writeSharedSettings(tempRoot, {paths: {cache: "cache"}});
        writeFileSync(path.join(tempRoot, ".gitignore"), "cache/\n");
        const result = spawnSync("node", [runnerPath, "--config", configPath, "--rerun-reason", "initial"], {
            cwd: tempRoot,
            encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(0);
        const summary = readSummary(result, tempRoot);
        expect(summary.activeSections).toContain("INSTRUCTIONS_CHANGED");
        expect(summary.commands.some(command => command.section === "INSTRUCTIONS_CHANGED")).toBe(true);
    });

    it("selects the link gate for docs and target changes, not unrelated consumer source", () => {
        const config = parseConfig(readFileSync(path.join(repoRoot, ".agents/config/qa-run.matrix.json"), "utf8"), "repo matrix");
        for (const file of ["README.md", "SECURITY.md", "docs/new-guide.md", ".agents/skills/example/data.txt", "distribution/example.json"]) {
            expect(detectActiveSections([file], config, "rerun").PUBLIC_DOCS_CHANGED, file).toBe(true);
        }
        expect(config.sections.PUBLIC_DOCS_CHANGED.commands.map(command => command.cmd)).toEqual([
            "npm run test:unit -- tests/documentation/local-links.test.mjs",
        ]);
        expect(detectActiveSections(["src/Application.php"], config, "rerun").INSTRUCTIONS_CHANGED).toBe(false);
        expect(detectActiveSections(["src/Application.php"], config, "rerun").PUBLIC_DOCS_CHANGED).toBe(false);
        expect(detectActiveSections([], config, "rerun").INSTRUCTIONS_CHANGED).toBe(false);
    });

    it("selects and executes the same local list and invalidates a changed private matrix", () => {
        const {root, matrix, run} = matrixConsumer();
        mkdirSync(path.dirname(matrix), {recursive: true});
        const local = matrix.replace(".matrix.json", ".matrix.local.json");
        writeFileSync(local, JSON.stringify({sectionOrder: [], sections: {}}));
        expect(run().stderr).toContain("UNSAFE_LOCAL");
        writeFileSync(path.join(root, ".gitignore"), "var/\n.agents/config/*.local.json\n");
        expect(readSummary(run(), root)).toMatchObject({status: "PASS", commands: []});
        expect(existsSync(matrix)).toBe(false);

        const team = sessionConfig();
        team.sections.ALWAYS_FULL.commands = ["exit 1", "exit 2"];
        writeFileSync(matrix, JSON.stringify(team));
        const override = commands => writeFileSync(local, JSON.stringify({sections: {ALWAYS_FULL: {commands}}}));
        override(["touch var/local"]);
        const preview = (...args) => JSON.parse(run("--dry-run", "--file", "x", "--json", ...args).stdout);
        const plan = preview();
        expect(plan.sections[0].commands).toEqual(["touch var/local"]);
        expect(preview("--config", matrix).sections[0].commands).toEqual(team.sections.ALWAYS_FULL.commands);
        const result = run();
        expect(result.status, result.stderr).toBe(0);
        expect(readSummary(result, root).matrixHash).toBe(plan.matrixHash);
        expect(existsSync(path.join(root, "var/local"))).toBe(true);
        expect(readFileSync(matrix, "utf8")).toBe(JSON.stringify(team));
        override(["echo '{}' > .agents/config/qa-run.matrix.local.json"]);
        expect(run().stdout).toContain("evidence=stale");

        writeFileSync(matrix, JSON.stringify({...team, sections: {ALWAYS_FULL: {...team.sections.ALWAYS_FULL, commands: [123]}}}));
        override(["true"]);
        expect(run().stderr).toContain(`INVALID_VALUE (${matrix}, sections)`);
    });

    it.each([
        ["repaired after a failed run", ["exit 3", "exit 4"], 3],
        ["replaced during a passing run", ["cp var/next.json .agents/config/qa-run.matrix.local.json"], 0],
    ])("requires a full final pass for an ignored matrix %s", (_, commands, status) => {
        const {root, matrix, run} = matrixConsumer();
        const local = matrix.replace(".matrix.json", ".matrix.local.json");
        const content = list => {
            const config = sessionConfig();
            config.sections.ALWAYS_FULL.commands = list;
            return JSON.stringify(config);
        };
        writeFileSync(path.join(root, ".gitignore"), "var/\n.agents/config/*.local.json\n");
        mkdirSync(path.dirname(matrix), {recursive: true});
        mkdirSync(path.join(root, "var"));
        writeFileSync(path.join(root, "var/next.json"), content(["exit 5"]));
        writeFileSync(local, content(commands));
        const session = ["--session", "var/session.json"];
        expect(run(...session, "--rerun-reason", "initial", "--snapshot-write", "var/snapshot.json").status).toBe(status);
        writeFileSync(local, content(["exit 5"]));

        const delta = run(...session, "--rerun-reason", "post-fix-delta", "--delta-from-snapshot", "var/snapshot.json");
        expect(delta.status, delta.stderr).toBe(0);
        expect(readSummary(delta, root).commands).toEqual([]);
        expect(JSON.parse(readFileSync(path.join(root, "var/session.json"), "utf8")).pendingFinalFullPass).toBe(true);
        expect(run(...session, "--rerun-reason", "full-final-pass").status).toBe(5);
    });

    it("initializes the consumer from the empty template and reports current evidence", () => {
        const {root, matrix, run} = matrixConsumer();
        writeFileSync(path.join(root, "example.ts"), "export {};");
        const result = run();
        expect(result.status, result.stderr).toBe(0);
        const template = readFileSync(path.join(repoRoot, ".agents/skills/qa-run/templates/qa-run.matrix.dist.json"), "utf8");
        expect(readFileSync(matrix, "utf8")).toBe(template);
        expect(JSON.parse(template)).toEqual({sectionOrder: [], sections: {}});
        expect(result.stdout).toContain("evidence=current commands=0");
        expect(readSummary(result, root)).toMatchObject({status: "PASS", commands: []});
    });

    it("requires a manual move for a legacy matrix and prefers the new path when both exist", () => {
        const {root, matrix, run} = matrixConsumer();
        const legacy = path.join(root, ".agents/qa-run.matrix.json");
        mkdirSync(path.dirname(legacy));
        writeFileSync(legacy, "legacy contents");
        const blocked = run();
        expect(blocked.status).toBe(2);
        expect(blocked.stderr).toContain("Move the existing QA matrix");
        expect(blocked.stderr).toContain(legacy);
        expect(blocked.stderr).toContain(matrix);
        expect(existsSync(matrix)).toBe(false);

        mkdirSync(path.dirname(matrix));
        const custom = JSON.stringify(sessionConfig());
        writeFileSync(matrix, custom);
        const result = run();
        expect(result.status, result.stderr).toBe(0);
        expect(readSummary(result, root).commands).toHaveLength(1);
        expect(readFileSync(matrix, "utf8")).toBe(custom);
        expect(readFileSync(legacy, "utf8")).toBe("legacy contents");
    });

    it("rejects unknown parser names in command output config", () => {
        expect(() => parseTestConfig({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: [
                        {
                            cmd: "node -e \"console.log('not reached')\"",
                            parser: "unknown-parser",
                        },
                    ],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        })).toThrow("parser must be one of: generic-tail, phpstan-json, eslint-json");
    });

    it("rejects command objects that use the removed command alias", () => {
        expect(() => parseTestConfig({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: [
                        {
                            command: "node -e \"console.log('not reached')\"",
                        },
                    ],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        })).toThrow('command object requires non-empty "cmd"');
    });

    it("rejects invalid rerun reason and snapshot argument combinations", () => {
        const {configPath, tempRoot} = writeMatrixConfig({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: ["node -e \"console.log('not reached')\""],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        });

        const cases = [
            {
                args: ["--rerun-reason", "initial", "--delta-from-snapshot", "snapshot.json"],
                stderr: "Initial rerun cannot use --delta-from-snapshot",
            },
            {
                args: ["--rerun-reason", "post-fix-delta"],
                stderr: "Delta rerun requires --delta-from-snapshot",
            },
            {
                args: ["--rerun-reason", "review-fix-delta"],
                stderr: "Delta rerun requires --delta-from-snapshot",
            },
            {
                args: ["--rerun-reason", "full-final-pass", "--delta-from-snapshot", "snapshot.json"],
                stderr: "Full final pass cannot use --delta-from-snapshot",
            },
            {
                args: ["--rerun-reason", "unknown-reason"],
                stderr: "Invalid value for --rerun-reason: unknown-reason",
            },
        ];

        for (const testCase of cases) {
            const result = runMatrixConfig(configPath, tempRoot, testCase.args);

            expect(result.status, testCase.stderr).toBe(2);
            expect(result.stderr, testCase.stderr).toContain(testCase.stderr);
        }
    });

    it("rejects invalid JSON snapshots during delta rerun", () => {
        const {configPath, tempRoot} = writeMatrixConfig(deltaSnapshotConfig());
        const snapshotPath = path.join(tempRoot, "invalid-json-snapshot.json");
        writeFileSync(snapshotPath, "{not-json\n", "utf-8");

        const result = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));

        expect(result.status).toBe(2);
        expect(result.stderr).toContain("Invalid JSON snapshot");
    });

    it("rejects unsupported snapshot versions during delta rerun", () => {
        const {configPath, tempRoot} = writeMatrixConfig(deltaSnapshotConfig());
        const snapshotPath = path.join(tempRoot, "unsupported-version-snapshot.json");
        writeFileSync(snapshotPath, JSON.stringify({
            version: 999,
            createdAt: "2026-01-01T00:00:00.000Z",
            files: {},
            repoRoot,
        }), "utf-8");

        const result = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));

        expect(result.status).toBe(2);
        expect(result.stderr).toContain("Unsupported snapshot version");
    });

    it("rejects snapshots from a different repo root during delta rerun", () => {
        const {configPath, tempRoot} = writeMatrixConfig(deltaSnapshotConfig());
        const snapshotPath = path.join(tempRoot, "repo-root-mismatch-snapshot.json");
        writeFileSync(snapshotPath, JSON.stringify({
            version: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
            files: {},
            repoRoot: "/definitely/not/current/repo",
        }), "utf-8");

        const result = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));

        expect(result.status).toBe(2);
        expect(result.stderr).toContain("Snapshot repo root mismatch");
    });

    it("runs only sections affected by changes since snapshot during delta rerun", () => {
        const repoTempRoot = mkdtempSync(path.join(repoRoot, "qa-run-delta-vitest-"));
        tempRoots.push(repoTempRoot);
        const repoTempName = path.basename(repoTempRoot);
        const config = {
            outputDefaults: outputDefaults(),
            sectionOrder: ["MARKDOWN_CHANGED", "JS_CHANGED"],
            sections: {
                MARKDOWN_CHANGED: {
                    patterns: [`${repoTempName}/**/*.md`],
                    commands: ["node -e \"console.log('markdown command ran')\""],
                    runOn: ["rerun"],
                    requiresFinalFullPass: false,
                },
                JS_CHANGED: {
                    patterns: [`${repoTempName}/**/*.mjs`],
                    commands: ["node -e \"console.log('js command ran')\""],
                    runOn: ["rerun"],
                    requiresFinalFullPass: false,
                },
            },
        };
        const {configPath, tempRoot} = writeMatrixConfig(config);
        const snapshotPath = path.join(tempRoot, "snapshot.json");

        const snapshotResult = runMatrixConfig(configPath, tempRoot, [
            "--snapshot-only",
            "--snapshot-write",
            snapshotPath,
        ]);
        expect(snapshotResult.status).toBe(0);

        writeFileSync(path.join(repoTempRoot, "changed.md"), "# changed\n", "utf-8");

        const result = runMatrixConfig(configPath, tempRoot, [
            "--rerun-reason",
            "post-fix-delta",
            "--delta-from-snapshot",
            snapshotPath,
        ]);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain("active=MARKDOWN_CHANGED\n");
        expect(result.stdout).not.toContain("JS_CHANGED=");
        expect(result.stdout).toContain("PASS [MARKDOWN_CHANGED]");
        expect(result.stdout).not.toContain("PASS [JS_CHANGED]");
        expect(result.stdout).not.toContain("js command ran");

        const summary = readSummary(result);
        expect(summary.mode).toBe("delta");
        expect(summary.activeSections).toEqual(["MARKDOWN_CHANGED"]);
        expect(summary.commands).toHaveLength(1);
        expect(summary.commands[0].section).toBe("MARKDOWN_CHANGED");
        expect(summary.skippedNoChanges).toEqual(["JS_CHANGED"]);
    });

    it("rejects invalid JSON session files", () => {
        const {configPath, tempRoot} = writeMatrixConfig(sessionConfig());
        const sessionPath = path.join(tempRoot, "invalid-json-session.json");
        writeFileSync(sessionPath, "{not-json\n", "utf-8");

        const result = runMatrixConfig(configPath, tempRoot, [
            "--session",
            sessionPath,
            "--rerun-reason",
            "initial",
        ]);

        expect(result.status).toBe(2);
        expect(result.stderr).toContain("Invalid JSON session");
    });

    it("rejects unsupported session versions", () => {
        const {configPath, tempRoot} = writeMatrixConfig(sessionConfig());
        const sessionPath = path.join(tempRoot, "unsupported-version-session.json");
        writeFileSync(sessionPath, JSON.stringify({
            version: 999,
            pendingFinalFullPass: false,
            pendingReasons: [],
        }), "utf-8");

        const result = runMatrixConfig(configPath, tempRoot, [
            "--session",
            sessionPath,
            "--rerun-reason",
            "initial",
        ]);

        expect(result.status).toBe(2);
        expect(result.stderr).toContain("Unsupported session version");
    });

    it("tracks pending final full pass through delta and clears it on full-final-pass", () => {
        const repoTempRoot = mkdtempSync(path.join(repoRoot, "qa-run-session-vitest-"));
        tempRoots.push(repoTempRoot);
        const repoTempName = path.basename(repoTempRoot);
        const {configPath, tempRoot} = writeMatrixConfig({
            outputDefaults: outputDefaults(),
            sectionOrder: ["RISK_CHANGED"],
            sections: {
                RISK_CHANGED: {
                    patterns: [`${repoTempName}/**/*.txt`],
                    commands: ["node -e \"console.log('risk command ran')\""],
                    runOn: ["full", "rerun"],
                    requiresFinalFullPass: true,
                },
            },
        });
        const snapshotPath = path.join(tempRoot, "snapshot.json");
        const sessionPath = path.join(tempRoot, "session.json");

        expect(runMatrixConfig(configPath, tempRoot, ["--snapshot-only", "--snapshot-write", snapshotPath]).status).toBe(0);
        writeFileSync(path.join(repoTempRoot, "changed.txt"), "changed\n", "utf-8");

        const delta = runMatrixConfig(configPath, tempRoot, [
            "--session",
            sessionPath,
            ...deltaArgs(snapshotPath),
        ]);

        expect(delta.status).toBe(0);
        expect(delta.stdout).toContain("Session: pending_final_full_pass=1");

        const deltaSummary = readSummary(delta);
        expect(deltaSummary.pendingFinalFullPass).toBe(true);
        expect(deltaSummary.pendingFinalFullPassReasons).toEqual([
            "section_requires_final_full_pass:RISK_CHANGED",
        ]);

        const pendingSession = readJson(sessionPath);
        expect(pendingSession.pendingFinalFullPass).toBe(true);
        expect(pendingSession.pendingReasons).toEqual([
            "section_requires_final_full_pass:RISK_CHANGED",
        ]);

        const finalFull = runMatrixConfig(configPath, tempRoot, [
            "--session",
            sessionPath,
            "--rerun-reason",
            "full-final-pass",
        ]);

        expect(finalFull.status).toBe(0);
        expect(finalFull.stdout).toContain("PASS [RISK_CHANGED]");
        expect(finalFull.stdout).toContain("Session: pending_final_full_pass=0");

        const finalSummary = readSummary(finalFull);
        expect(finalSummary.mode).toBe("full");
        expect(finalSummary.pendingFinalFullPass).toBe(false);
        expect(finalSummary.pendingFinalFullPassReasons).toEqual([]);

        const clearedSession = readJson(sessionPath);
        expect(clearedSession.pendingFinalFullPass).toBe(false);
        expect(clearedSession.pendingReasons).toEqual([]);
        expect(clearedSession.lastFullPass).toEqual(expect.objectContaining({
            matrixHash: clearedSession.matrixHash,
        }));
    });

    it("uses @git-visible for any changed repo file and rejects overriding built-in pattern sets", () => {
        const repoTempRoot = mkdtempSync(path.join(repoRoot, "qa-run-git-visible-vitest-"));
        tempRoots.push(repoTempRoot);
        const repoTempName = path.basename(repoTempRoot);
        const {configPath, tempRoot} = writeMatrixConfig({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ANY_CHANGED"],
            sections: {
                ANY_CHANGED: {
                    patterns: ["@git-visible"],
                    commands: ["node -e \"console.log('git visible command ran')\""],
                    runOn: ["rerun"],
                    requiresFinalFullPass: false,
                },
            },
        });
        const snapshotPath = path.join(tempRoot, "snapshot.json");

        expect(runMatrixConfig(configPath, tempRoot, ["--snapshot-only", "--snapshot-write", snapshotPath]).status).toBe(0);
        writeFileSync(path.join(repoTempRoot, "changed.anything"), "changed\n", "utf-8");

        const result = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));

        expect(result.status).toBe(0);
        expect(result.stdout).toMatch(/active=(?:[^\n]*,)?ANY_CHANGED(?:,|\n)/);
        expect(result.stdout).toContain("PASS [ANY_CHANGED]");

        const summary = readSummary(result);
        expect(summary.activeSections).toEqual(["ANY_CHANGED"]);
        expect(summary.commands[0].status).toBe("PASS");

        for (const builtInName of ["git-visible", "php-safe", "js-ts-safe"]) {
            expect(() => parseTestConfig({
                patternSets: {
                    [builtInName]: [`${repoTempName}/**/*`],
                },
                outputDefaults: outputDefaults(),
                sectionOrder: ["ANY_CHANGED"],
                sections: {
                    ANY_CHANGED: {
                        patterns: [`@${builtInName}`],
                        commands: ["node -e \"console.log('not reached')\""],
                        runOn: ["rerun"],
                        requiresFinalFullPass: false,
                    },
                },
            })).toThrow(`Config patternSets cannot override built-in pattern set "@${builtInName}".`);
        }
    });

    it("skips cached rerun commands and invalidates them when inputs change", () => {
        const {config, inputPath, tempRoot} = createCacheConfig("changed.mjs");
        const counterPath = path.join(tempRoot, "counter.txt");
        config.patternSets = {
            "repo-node": ["@js-ts-safe"],
        };
        config.sections.CACHE_CHANGED.patterns = ["@repo-node"];
        config.sections.CACHE_CHANGED.cache = {
            enabled: true,
        };
        config.sections.CACHE_CHANGED.commands = [counterCommand(counterPath)];
        const {configPath} = writeMatrixConfig(config, tempRoot);
        const snapshotPath = path.join(tempRoot, "snapshot.json");

        expect(runMatrixConfig(configPath, tempRoot, ["--snapshot-only", "--snapshot-write", snapshotPath]).status).toBe(0);
        writeFileSync(inputPath, "first\n", "utf-8");

        const first = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));
        expect(first.status).toBe(0);
        expect(first.stdout).toContain("PASS [CACHE_CHANGED]");
        expect(readCounter(counterPath)).toBe(1);

        const second = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));
        expect(second.status).toBe(0);
        expect(second.stdout).toContain("SKIP-CACHED [CACHE_CHANGED]");
        expect(readCounter(counterPath)).toBe(1);

        const summary = readSummary(second);
        expect(summary.commands[0].status).toBe("SKIP-CACHED");
        expect(summary.commands[0].cached).toBe(true);
        expect(summary.commands[0].cache.hit).toBe(true);
        expect(summary.commands[0].stdoutLog.startsWith(`${summary.artifactsDir}/commands/`)).toBe(true);
        expect(summary.commands[0].cache.previousStdoutLog).not.toBe(summary.commands[0].stdoutLog);
        expect(readArtifact(summary.commands[0].stdoutLog)).toContain("SKIP-CACHED");
        expect(readArtifact(summary.commands[0].stdoutLog)).toContain(`previous_stdout=${summary.commands[0].cache.previousStdoutLog}`);

        const clean = runMatrixConfig(configPath, tempRoot, [
            ...deltaArgs(snapshotPath),
            "--no-cache",
        ]);
        expect(clean.status).toBe(0);
        expect(clean.stdout).toContain("PASS [CACHE_CHANGED]");
        expect(clean.stdout).not.toContain("SKIP-CACHED [CACHE_CHANGED]");
        expect(readCounter(counterPath)).toBe(2);

        writeFileSync(inputPath, "second\n", "utf-8");
        const third = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));

        expect(third.status).toBe(0);
        expect(third.stdout).toContain("PASS [CACHE_CHANGED]");
        expect(third.stdout).not.toContain("SKIP-CACHED [CACHE_CHANGED]");
        expect(readCounter(counterPath)).toBe(3);

        const fourth = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));
        expect(fourth.status).toBe(0);
        expect(fourth.stdout).toContain("SKIP-CACHED [CACHE_CHANGED]");
        expect(readCounter(counterPath)).toBe(3);
    }, 30_000);

    it("stores mutating command cache under the post-command fingerprint", () => {
        const {config, inputPath, tempRoot} = createCacheConfig("changed.txt");
        const counterPath = path.join(tempRoot, "counter.txt");
        config.sections.CACHE_CHANGED.cache = {
            enabled: true,
        };
        config.sections.CACHE_CHANGED.commands = [mutatingInputCommand(inputPath, counterPath)];
        const {configPath} = writeMatrixConfig(config, tempRoot);
        const snapshotPath = path.join(tempRoot, "snapshot.json");

        expect(runMatrixConfig(configPath, tempRoot, ["--snapshot-only", "--snapshot-write", snapshotPath]).status).toBe(0);
        writeFileSync(inputPath, "needs fix\n", "utf-8");

        const first = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));
        expect(first.status).toBe(0);
        expect(first.stdout).toContain("PASS [CACHE_CHANGED]");
        expect(readCounter(counterPath)).toBe(1);
        expect(readFileSync(inputPath, "utf-8")).toBe("fixed\n");

        const second = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));
        expect(second.status).toBe(0);
        expect(second.stdout).toContain("SKIP-CACHED [CACHE_CHANGED]");
        expect(readCounter(counterPath)).toBe(1);
        expect(readSummary(second).commands[0].cache.mutatedInputs).toBe(true);

        writeFileSync(inputPath, "needs fix\n", "utf-8");
        const third = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));
        expect(third.status).toBe(0);
        expect(third.stdout).toContain("PASS [CACHE_CHANGED]");
        expect(third.stdout).not.toContain("SKIP-CACHED [CACHE_CHANGED]");
        expect(readCounter(counterPath)).toBe(2);
        expect(readFileSync(inputPath, "utf-8")).toBe("fixed\n");
    });

    it("disables section cache when patterns are empty or enabled is not true", () => {
        const config = parseTestConfig({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL", "FILES_CHANGED"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    cache: {
                        enabled: true,
                    },
                    commands: ["node -e \"console.log('not reached')\""],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
                FILES_CHANGED: {
                    patterns: ["**/*.mjs"],
                    commands: ["node -e \"console.log('not reached')\""],
                    runOn: ["rerun"],
                    requiresFinalFullPass: false,
                },
            },
        });

        expect(config.sections.ALWAYS_FULL.cache.enabled).toBe(false);
        expect(config.sections.FILES_CHANGED.cache.enabled).toBe(false);
    });

    it("does not store failing command results as reusable pass cache", () => {
        const {config, inputPath, tempRoot} = createCacheConfig("changed.txt");
        const counterPath = path.join(tempRoot, "counter.txt");
        config.sections.CACHE_CHANGED.cache = {
            enabled: true,
        };
        config.sections.CACHE_CHANGED.commands = [`${counterCommand(counterPath)}; exit 6`];
        const {configPath} = writeMatrixConfig(config, tempRoot);
        const snapshotPath = path.join(tempRoot, "snapshot.json");

        expect(runMatrixConfig(configPath, tempRoot, ["--snapshot-only", "--snapshot-write", snapshotPath]).status).toBe(0);
        writeFileSync(inputPath, "first\n", "utf-8");

        const first = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));
        const second = runMatrixConfig(configPath, tempRoot, deltaArgs(snapshotPath));

        expect(first.status).toBe(6);
        expect(second.status).toBe(6);
        expect(second.stdout).not.toContain("SKIP-CACHED");
        expect(readCounter(counterPath)).toBe(2);
    });

    it("rejects command cache and invalid pattern set declarations", () => {
        expect(() => parseTestConfig({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: [
                        {
                            cmd: "node -e \"console.log('not reached')\"",
                            cache: {
                                enabled: true,
                            },
                        },
                    ],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        })).toThrow("command cache is not supported");

        expect(() => parseTestConfig({
            outputDefaults: outputDefaults(),
            sectionOrder: ["FILES_CHANGED"],
            sections: {
                FILES_CHANGED: {
                    patterns: ["**/*.mjs"],
                    cache: {
                        enabled: true,
                        envkeys: ["NODE_ENV"],
                    },
                    commands: ["node -e \"console.log('not reached')\""],
                    runOn: ["rerun"],
                    requiresFinalFullPass: false,
                },
            },
        })).toThrow('cache supports only "enabled" and "envKeys"; unknown keys: envkeys');

        expect(() => parseTestConfig({
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: ["@missing-set"],
                    commands: ["node -e \"console.log('not reached')\""],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        })).toThrow('Unknown pattern set "@missing-set"');

        expect(() => parseTestConfig({
            patternSets: {
                first: ["@second"],
                second: ["@first"],
            },
            outputDefaults: outputDefaults(),
            sectionOrder: ["ALWAYS_FULL"],
            sections: {
                ALWAYS_FULL: {
                    patterns: [],
                    commands: ["node -e \"console.log('not reached')\""],
                    runOn: ["full"],
                    requiresFinalFullPass: false,
                },
            },
        })).toThrow("Circular pattern set reference");
    });
});

function outputDefaults() {
    return {
        outputMode: "quiet-on-pass",
        failTailLines: 120,
        maxOutputBytes: 20000,
        parserInputBytes: 5242880,
        stripAnsi: true,
        parser: "generic-tail",
    };
}

function runMatrix(config, args = ["--rerun-reason", "initial"]) {
    const {configPath, tempRoot} = writeMatrixConfig(config);
    return runMatrixConfig(configPath, tempRoot, args);
}

function matrixConsumer() {
    const root = mkdtempSync(path.join(os.tmpdir(), "qa-matrix-consumer-"));
    tempRoots.push(root);
    expect(spawnSync("git", ["init", "--quiet", root]).status).toBe(0);
    writeFileSync(path.join(root, ".gitignore"), "var/\n");
    return {
        root,
        matrix: path.join(root, ".agents/config/qa-run.matrix.json"),
        run: (...args) => spawnSync(process.execPath, [runnerPath, ...args], {cwd: root, encoding: "utf8"}),
    };
}

function writeMatrixConfig(config, existingTempRoot = null) {
    const tempRoot = existingTempRoot ?? mkdtempSync(path.join(os.tmpdir(), "qa-run-vitest-"));
    if (!tempRoots.includes(tempRoot)) {
        tempRoots.push(tempRoot);
    }
    const configPath = path.join(tempRoot, "matrix.json");
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");

    return {configPath, tempRoot};
}

function runMatrixConfig(configPath, _tempRoot, args) {
    // Runs against repoRoot intentionally (snapshot/delta fixtures live there).
    // Its cache comes from the repo env, not an external temporary directory.
    return spawnSync("node", [
        runnerPath,
        "--config",
        configPath,
        ...args,
    ], {
        cwd: repoRoot,
        encoding: "utf-8",
    });
}

function readSummary(result, root = repoRoot) {
    const output = `${result.stdout}\n${result.stderr}`;
    const match = output.match(/INFO: QA summary written: (.+)$/m);
    expect(match, output).not.toBeNull();

    const summaryPath = path.resolve(root, match[1]);
    return JSON.parse(readFileSync(summaryPath, "utf-8"));
}

function readArtifact(artifactPath) {
    return readFileSync(path.resolve(repoRoot, artifactPath), "utf-8");
}

function readJson(jsonPath) {
    return JSON.parse(readFileSync(jsonPath, "utf-8"));
}

function parseTestConfig(config) {
    return parseConfig(JSON.stringify(config), "test-matrix.json");
}

function deltaSnapshotConfig() {
    return {
        outputDefaults: outputDefaults(),
        sectionOrder: ["FILES_CHANGED"],
        sections: {
            FILES_CHANGED: {
                patterns: ["**/*.mjs"],
                commands: ["node -e \"console.log('not reached')\""],
                runOn: ["rerun"],
                requiresFinalFullPass: false,
            },
        },
    };
}

function sessionConfig() {
    return {
        outputDefaults: outputDefaults(),
        sectionOrder: ["ALWAYS_FULL"],
        sections: {
            ALWAYS_FULL: {
                patterns: [],
                commands: ["node -e \"console.log('not reached')\""],
                runOn: ["full"],
                requiresFinalFullPass: false,
            },
        },
    };
}

function createCacheConfig(inputFileName) {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "qa-run-vitest-"));
    tempRoots.push(tempRoot);
    const repoTempRoot = mkdtempSync(path.join(repoRoot, "qa-run-cache-vitest-"));
    tempRoots.push(repoTempRoot);
    const repoTempName = path.basename(repoTempRoot);
    const inputPath = path.join(repoTempRoot, inputFileName);

    return {
        config: {
            outputDefaults: outputDefaults(),
            sectionOrder: ["CACHE_CHANGED"],
            sections: {
                CACHE_CHANGED: {
                    patterns: [`${repoTempName}/**/*`],
                    commands: [],
                    runOn: ["rerun"],
                    requiresFinalFullPass: false,
                },
            },
        },
        inputPath,
        tempRoot,
    };
}

function counterCommand(counterPath) {
    const script = [
        "const fs = require('node:fs')",
        `const p = ${JSON.stringify(counterPath)}`,
        "const n = fs.existsSync(p) ? Number(fs.readFileSync(p, 'utf-8')) : 0",
        "fs.writeFileSync(p, String(n + 1))",
    ].join("; ");
    return `node -e ${JSON.stringify(script)}`;
}

function mutatingInputCommand(inputPath, counterPath) {
    const script = [
        "const fs = require('node:fs')",
        `const input = ${JSON.stringify(inputPath)}`,
        `const counter = ${JSON.stringify(counterPath)}`,
        "const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf-8')) : 0",
        "fs.writeFileSync(counter, String(n + 1))",
        "if (fs.readFileSync(input, 'utf-8').includes('needs fix')) fs.writeFileSync(input, 'fixed\\n')",
    ].join("; ");
    return `node -e ${JSON.stringify(script)}`;
}

function deltaArgs(snapshotPath) {
    return [
        "--rerun-reason",
        "post-fix-delta",
        "--delta-from-snapshot",
        snapshotPath,
    ];
}

function readCounter(counterPath) {
    return Number(readFileSync(counterPath, "utf-8"));
}
