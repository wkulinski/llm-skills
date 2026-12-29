import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "../../helpers/bounded-spawn-sync.mjs";
import {describe, expect, it} from "vitest";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../");
const BUILDER = path.join(ROOT, ".agents/skills/_shared/scripts/context-scout-report-builder.mjs");

describe("context scout report builder", () => {
    it("rejects artifacts in the system temporary directory", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-scout-builder-system-tmp-"));
        const ledger = path.join(dir, "ledger.json");
        const criteria = path.join(dir, "criteria.json");
        fs.writeFileSync(criteria, JSON.stringify({criteria: [{id: "C1", description: "Map the flow."}]}));
        const result = spawnSync(process.execPath, [BUILDER, "init", ledger, "--head", "HEAD", "--criteria", criteria, "--mode", "targeted"], {
            cwd: ROOT,
            encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toMatch(/must be inside the project cache directory/);
    });

    it("stores enriched criteria in the ledger for every builder validation path", () => {
        const dir = fs.mkdtempSync(path.join(ROOT, "var", "agent", "cache", "context-scout-builder-test-"));
        const ledger = path.join(dir, "ledger.json");
        const criteria = path.join(dir, "criteria.json");
        fs.writeFileSync(criteria, JSON.stringify({criteria: [{id: "C1", description: "Map the flow.", forbid_negative_claims: true, required_evidence: [{path: "AGENTS.md", relation: "defines", anchors: ["Repository Guidelines"]}]}]}));
        const result = spawnSync(process.execPath, [BUILDER, "init", ledger, "--head", "HEAD", "--criteria", criteria, "--mode", "targeted"], {
            cwd: ROOT,
            encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(fs.readFileSync(ledger, "utf8")).criteria_entries).toEqual([{id: "C1", description: "Map the flow.", forbid_negative_claims: true, required_evidence: [{path: "AGENTS.md", relation: "defines", anchors: ["Repository Guidelines"]}]}]);
    });

    it("refuses to overwrite source files", () => {
        const sourcePath = path.join(ROOT, "AGENTS.md");
        const dir = fs.mkdtempSync(path.join(ROOT, "var", "agent", "cache", "context-scout-builder-test-"));
        const criteria = path.join(dir, "criteria.json");
        fs.writeFileSync(criteria, JSON.stringify({criteria: [{id: "C1", description: "Map the flow."}]}));
        const result = spawnSync(process.execPath, [BUILDER, "init", sourcePath, "--head", "HEAD", "--criteria", criteria, "--mode", "targeted"], {
            cwd: ROOT,
            encoding: "utf8",
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/must be inside the project cache directory/);
    });

    it("records read ranges and permits a justified follow-up on the same file", () => {
        const dir = fs.mkdtempSync(path.join(ROOT, "var", "agent", "cache", "context-scout-builder-test-"));
        const ledger = path.join(dir, "ledger.json");
        const criteria = path.join(dir, "criteria.json");
        fs.writeFileSync(criteria, JSON.stringify({criteria: [{id: "C1", description: "Map the flow."}]}));
        const init = spawnSync(process.execPath, [BUILDER, "init", ledger, "--head", "HEAD", "--criteria", criteria, "--mode", "targeted"], {
            cwd: ROOT,
            encoding: "utf8",
        });
        expect(init.status, init.stderr).toBe(0);
        const covered = spawnSync(process.execPath, [
            BUILDER,
            "add-covered-path",
            ledger,
            "--path",
            "./AGENTS.md",
            "--line-start",
            "1",
            "--line-end",
            "1",
            "--relation",
            "defines",
        ], {cwd: ROOT, encoding: "utf8"});
        expect(covered.status, covered.stderr).toBe(0);
        const followUp = spawnSync(process.execPath, [
            BUILDER,
            "add-follow-up",
            ledger,
            "--path",
            "README.md",
            "--reason",
            "parent needs implementation-level read",
        ], {cwd: ROOT, encoding: "utf8"});
        expect(followUp.status, followUp.stderr).toBe(0);
        const duplicate = spawnSync(process.execPath, [
            BUILDER,
            "add-follow-up",
            ledger,
            "--path",
            "AGENTS.md",
            "--reason",
            "read the remaining workflow beyond line 1",
        ], {cwd: ROOT, encoding: "utf8"});
        expect(duplicate.status, duplicate.stderr).toBe(0);
        const value = JSON.parse(fs.readFileSync(ledger, "utf8"));
        expect(value.read_coverage.covered).toHaveLength(1);
        expect(value.read_coverage.follow_up).toEqual([{path: "README.md", reason: "parent needs implementation-level read"}, {path: "AGENTS.md", reason: "read the remaining workflow beyond line 1"}]);
    });

    it("accepts a declared read purpose on covered evidence", () => {
        const dir = fs.mkdtempSync(path.join(ROOT, "var", "agent", "cache", "context-scout-builder-test-"));
        const ledger = path.join(dir, "ledger.json");
        const criteria = path.join(dir, "criteria.json");
        fs.writeFileSync(criteria, JSON.stringify({criteria: [{id: "C1", description: "Map the flow."}]}));
        const init = spawnSync(process.execPath, [BUILDER, "init", ledger, "--head", "HEAD", "--criteria", criteria, "--mode", "targeted"], {
            cwd: ROOT,
            encoding: "utf8",
        });
        expect(init.status, init.stderr).toBe(0);
        const covered = spawnSync(process.execPath, [
            BUILDER,
            "add-covered-path",
            ledger,
            "--path", "AGENTS.md",
            "--line-start", "1",
            "--line-end", "1",
            "--purpose", "discovery",
            "--source", "scout",
            "--read-mode", "range",
        ], {cwd: ROOT, encoding: "utf8"});
        expect(covered.status, covered.stderr).toBe(0);
        expect(JSON.parse(fs.readFileSync(ledger, "utf8")).read_coverage.covered[0]).toMatchObject({
            path: "AGENTS.md",
            purpose: "discovery",
            source: "scout",
            read_mode: "range",
        });
    });

    it("accepts a complete report in one batch and renders it from the ledger", () => {
        const dir = fs.mkdtempSync(path.join(ROOT, "var", "agent", "cache", "context-scout-builder-test-"));
        const ledger = path.join(dir, "ledger.json");
        const output = path.join(dir, "report.json");
        const criteria = path.join(dir, "criteria.json");
        fs.writeFileSync(criteria, JSON.stringify({criteria: [{id: "C1", description: "Map the flow."}]}));
        const init = spawnSync(process.execPath, [BUILDER, "init", ledger, "--head", "HEAD", "--criteria", criteria, "--mode", "targeted"], {
            cwd: ROOT,
            encoding: "utf8",
        });
        expect(init.status, init.stderr).toBe(0);
        const report = {
            version: 1,
            status: "COMPLETE",
            mode: "targeted",
            findings: [{criterion_id: "C1", claim: "AGENTS defines rules", claim_type: "observed", confidence: "high", anchors: ["Repository Guidelines"], evidence: [{path: "AGENTS.md", line_start: 1, line_end: 1}]}],
            coverage: [{criterion_id: "C1", status: "covered", evidence: []}],
            read_coverage: {covered: [], follow_up: []},
            risks: [],
            omitted: [],
            next_step: "none",
        };
        const batch = spawnSync(process.execPath, [BUILDER, "batch", ledger], {cwd: ROOT, encoding: "utf8", input: `${JSON.stringify(report)}\n`});
        expect(batch.status, batch.stderr).toBe(0);
        const render = spawnSync(process.execPath, [BUILDER, "render", ledger, "--status", "COMPLETE", "--output", output], {cwd: ROOT, encoding: "utf8"});
        expect(render.status, render.stderr).toBe(0);
        expect(JSON.parse(fs.readFileSync(output, "utf8"))).toMatchObject({status: "COMPLETE", findings: [{claim_type: "observed"}]});
    });

    it("batch-renders a complete report in one builder invocation", () => {
        const dir = fs.mkdtempSync(path.join(ROOT, "var", "agent", "cache", "context-scout-builder-test-"));
        const ledger = path.join(dir, "ledger.json");
        const output = path.join(dir, "report.json");
        const criteria = path.join(dir, "criteria.json");
        fs.writeFileSync(criteria, JSON.stringify({criteria: [{id: "C1", description: "Map the flow."}]}));
        const init = spawnSync(process.execPath, [BUILDER, "init", ledger, "--head", "HEAD", "--criteria", criteria, "--mode", "targeted"], {
            cwd: ROOT,
            encoding: "utf8",
        });
        expect(init.status, init.stderr).toBe(0);
        const report = {
            version: 1,
            status: "COMPLETE",
            mode: "targeted",
            findings: [{criterion_id: "C1", claim: "AGENTS defines rules", claim_type: "observed", confidence: "high", anchors: ["Repository Guidelines"], evidence: [{path: "AGENTS.md", line_start: 1, line_end: 1}]}],
            coverage: [{criterion_id: "C1", status: "covered", evidence: []}],
            read_coverage: {covered: [], follow_up: []},
            risks: [],
            omitted: [],
            next_step: "none",
        };
        const result = spawnSync(process.execPath, [BUILDER, "batch-render", ledger, "--status", "COMPLETE", "--output", output], {
            cwd: ROOT,
            encoding: "utf8",
            input: `${JSON.stringify(report)}\n`,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(fs.readFileSync(output, "utf8"))).toMatchObject({status: "COMPLETE", findings: [{claim_type: "observed"}]});
        expect(JSON.parse(fs.readFileSync(ledger, "utf8")).batch_report).toMatchObject({status: "COMPLETE"});
    });

    it.each([
        ["INCOMPLETE", {criterion_id: "C1", status: "blocked", reason: "bounded discovery ended before direct verification"}],
        ["BLOCKED", {criterion_id: "C1", status: "blocked", reason: "the controlled attempt was blocked before discovery"}],
    ])("batch-renders %s without coercing the final status", (status, coverageEntry) => {
        const dir = fs.mkdtempSync(path.join(ROOT, "var", "agent", "cache", "context-scout-builder-status-test-"));
        const ledger = path.join(dir, "ledger.json");
        const output = path.join(dir, "report.json");
        const criteria = path.join(dir, "criteria.json");
        fs.writeFileSync(criteria, JSON.stringify({criteria: [{id: "C1", description: "Map the flow."}]}));
        const init = spawnSync(process.execPath, [BUILDER, "init", ledger, "--head", "HEAD", "--criteria", criteria, "--mode", "targeted"], {
            cwd: ROOT,
            encoding: "utf8",
        });
        expect(init.status, init.stderr).toBe(0);

        const report = {
            version: 1,
            status,
            mode: "targeted",
            findings: [],
            coverage: [coverageEntry],
            read_coverage: {covered: [], follow_up: []},
            risks: [],
            omitted: [],
            next_step: "parent should decide whether to retry",
        };
        const result = spawnSync(process.execPath, [BUILDER, "batch-render", ledger, "--status", status, "--output", output], {
            cwd: ROOT,
            encoding: "utf8",
            input: `${JSON.stringify(report)}\n`,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(fs.readFileSync(output, "utf8"))).toMatchObject({status, findings: []});
        expect(JSON.parse(fs.readFileSync(ledger, "utf8")).batch_report).toMatchObject({status});
    });

    it("rejects a batch-render status that differs from the payload", () => {
        const dir = fs.mkdtempSync(path.join(ROOT, "var", "agent", "cache", "context-scout-builder-status-test-"));
        const ledger = path.join(dir, "ledger.json");
        const output = path.join(dir, "report.json");
        const criteria = path.join(dir, "criteria.json");
        fs.writeFileSync(criteria, JSON.stringify({criteria: [{id: "C1", description: "Map the flow."}]}));
        const init = spawnSync(process.execPath, [BUILDER, "init", ledger, "--head", "HEAD", "--criteria", criteria, "--mode", "targeted"], {
            cwd: ROOT,
            encoding: "utf8",
        });
        expect(init.status, init.stderr).toBe(0);
        const report = {
            version: 1,
            status: "INCOMPLETE",
            mode: "targeted",
            findings: [],
            coverage: [{criterion_id: "C1", status: "blocked", reason: "not enough evidence"}],
            read_coverage: {covered: [], follow_up: []},
            risks: [],
            omitted: [],
            next_step: "retry",
        };
        const result = spawnSync(process.execPath, [BUILDER, "batch-render", ledger, "--status", "COMPLETE", "--output", output], {
            cwd: ROOT,
            encoding: "utf8",
            input: `${JSON.stringify(report)}\n`,
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/status must match report status/);
        expect(fs.existsSync(output)).toBe(false);
    });
});
