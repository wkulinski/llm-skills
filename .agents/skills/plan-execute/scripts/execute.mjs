#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

import {parsePackageDifficulty} from "../../_shared/scripts/task-plan/difficulty.mjs";
import {isMainModule} from "../../_shared/scripts/is-main-module.mjs";
import {assertPersistentAgentPath, resolvePersistentAgentRoot} from "../../_shared/scripts/artifact-path.mjs";
import {completeWorkPackage as completeTaskPlanWorkPackage, loadPlanFile} from "../../_shared/scripts/task-plan/store.mjs";
import {writeFileAtomic} from "../../_shared/scripts/task-plan/atomic-file.mjs";
import {
    parseExecutionContract,
    parsePlanDocument,
    parseQuestions,
    parseRisks,
} from "../../_shared/scripts/task-plan/validate.mjs";

const PLAN_PREFIX = "docs/plans/";

export class PlanExecuteError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = "PlanExecuteError";
        this.code = code;
        this.details = details;
    }
}

export function resolvePlanPath({
    repoRoot = process.cwd(),
    explicitPath,
    fsOps = fs,
} = {}) {
    const root = path.resolve(repoRoot);
    const pointerPath = resolvePointerPath(root);
    const source = explicitPath ? "explicit" : "last-plan";
    const candidate = explicitPath ?? readPointer(pointerPath, fsOps);
    const absolute = path.resolve(root, candidate);
    const relative = path.relative(root, absolute).split(path.sep).join("/");

    if (!isInsideRoot(relative) || !relative.startsWith(PLAN_PREFIX) || !relative.endsWith(".md")) {
        throw new PlanExecuteError(
            "INVALID_PLAN_PATH",
            "Plan path must point to a Markdown file under docs/plans/.",
            {path: candidate},
        );
    }
    if (!fsOps.existsSync(absolute) || !fsOps.statSync(absolute).isFile()) {
        throw new PlanExecuteError("PLAN_NOT_FOUND", `Plan does not exist: ${relative}.`, {path: relative});
    }

    return {absolute, relative, source, pointerPath};
}

export function loadExecutionPlan({planPath, repoRoot = process.cwd(), fsOps = fs} = {}) {
    let loaded;
    try {
        loaded = loadPlanFile({repoRoot, planPath, fsOps});
    } catch (error) {
        throw translateExecutionError(error);
    }
    if (loaded.status !== "ready") {
        const reason = loaded.validation?.blocked_reason ?? null;
        const hint = reason === "review_pending"
            ? " Review the plan in $task-plan and record the decision with store.mjs record-review before executing it."
            : "";
        throw new PlanExecuteError("PLAN_NOT_READY", `Plan validation status is ${loaded.status}${reason ? ` (${reason})` : ""}.${hint}`, {
            errors: loaded.validation?.errors ?? [],
            blocked_reason: reason,
        });
    }
    const parsed = parsePlanDocument(loaded.markdown);
    return {
        ...loaded,
        repoRoot: path.resolve(repoRoot),
        body: parsed.body,
        packages: loaded.validation.packages,
        execution: parseExecutionContract(parsed.body),
        decisions: parseQuestions(parsed.body).entries,
        risks: parseRisks(parsed.body),
    };
}

export function selectNextWorkPackage(plan) {
    const next = plan.execution.items.find((item) => !item.completed);
    if (!next) {
        return {action: "complete", selected: null};
    }
    const packageRecord = plan.packages.find((item) => item.id === next.id);
    if (!packageRecord) {
        throw new PlanExecuteError("INVALID_PLAN", `Execution references unknown work package: ${next.id}.`);
    }
    const {assessment} = parsePackageDifficulty(packageRecord.body);
    return {
        action: "execute",
        selected: {
            id: packageRecord.id,
            title: packageRecord.title,
            body: packageRecord.body,
            estimatedSize: packageField(packageRecord.body, "Estimated size"),
            decisions: plan.decisions ?? [],
            risks: (plan.risks ?? [])
                .filter((risk) => risk.work_packages.length === 0 || risk.work_packages.includes(packageRecord.id))
                .map(({work_packages: scope, ...risk}) => ({...risk, scope: scope.length === 0 ? "plan" : "work-package"})),
            difficulty: assessment ? {level: assessment.level, rationale: assessment.rationale} : null,
        },
    };
}

function packageField(packageBody, label) {
    return packageBody.match(new RegExp(`^\\s*-\\s+${label}:\\s*(.*)$`, "m"))?.[1]?.trim() ?? "";
}

export function writeLastPlanPointer({
    planPath,
    repoRoot = process.cwd(),
    fsOps = fs,
} = {}) {
    const resolved = resolvePlanPath({repoRoot, explicitPath: planPath, fsOps});
    const pointerPath = resolvePointerPath(path.resolve(repoRoot));
    writeFileAtomic(pointerPath, `${resolved.relative}\n`, {fsOps});
    return {path: pointerPath, value: resolved.relative};
}

export function completeExecutionWorkPackage({
    planPath,
    wpId,
    evidence,
    repoRoot = process.cwd(),
    fsOps = fs,
} = {}, options = {}) {
    try {
        const resolved = resolvePlanPath({repoRoot, explicitPath: planPath, fsOps});
        const pointer = writeLastPlanPointer({planPath: resolved.absolute, repoRoot, fsOps});
        const completed = completeTaskPlanWorkPackage({repoRoot, planPath: resolved.absolute, wpId, evidence, fsOps}, options);
        return {...completed, pointer};
    } catch (error) {
        throw translateExecutionError(error);
    }
}

function resolvePointerPath(repoRoot) {
    const root = path.resolve(repoRoot);
    return assertPersistentAgentPath("plan-execute",
        path.join(resolvePersistentAgentRoot("plan-execute", root), "last-plan.txt"), root);
}

function readPointer(pointerPath, fsOps) {
    if (!fsOps.existsSync(pointerPath)) {
        throw new PlanExecuteError("PLAN_PATH_REQUIRED", "No last plan pointer exists; provide an explicit plan path.");
    }
    const values = fsOps.readFileSync(pointerPath, "utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (values.length !== 1) {
        throw new PlanExecuteError("INVALID_LAST_PLAN_POINTER", "Last plan pointer must contain exactly one path.");
    }
    return values[0];
}

function isInsideRoot(relative) {
    return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function translateExecutionError(error) {
    if (error instanceof Error && typeof error.code === "string") {
        return new PlanExecuteError(error.code, error.message, error.details ?? {});
    }
    return error;
}

function parseArgs(argv) {
    const result = {_: []};
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (!token.startsWith("--")) {
            result._.push(token);
            continue;
        }
        const key = token.slice(2).replaceAll("-", "_");
        const next = index + 1 < argv.length ? argv[index + 1] : null;
        if (next === null || next.startsWith("--")) {
            result[key] = true;
        } else {
            result[key] = next;
            index += 1;
        }
    }
    return result;
}

function usage() {
    return [
        "Usage:",
        "  execute.mjs resolve [--path <plan>] [--root <repo>]",
        "  execute.mjs next [--path <plan>] [--root <repo>]",
        "  execute.mjs complete --path <plan> --wp <WPn> --evidence <text> [--root <repo>]",
    ].join("\n");
}

async function main(argv) {
    const args = parseArgs(argv);
    const command = args._[0];
    if (args.help || !command) {
        process.stdout.write(`${usage()}\n`);
        return;
    }

    const flags = command === "complete" ? ["_", "path", "root", "wp", "evidence"] : ["_", "path", "root"];
    if (!["resolve", "next", "complete"].includes(command) || args._.length !== 1
        || Object.keys(args).some((key) => !flags.includes(key))) {
        throw new PlanExecuteError("INVALID_ARGUMENT", usage());
    }
    const repoRoot = path.resolve(args.root ?? process.cwd());

    let result;
    if (command === "complete") {
        if (!args.path || !args.wp || !args.evidence) {
            throw new PlanExecuteError(
                "INVALID_ARGUMENT",
                "complete requires --path, --wp and --evidence.",
            );
        }
        result = completeExecutionWorkPackage({
            planPath: args.path,
            repoRoot,
            wpId: args.wp,
            evidence: args.evidence,
        });
    } else {
        const resolved = resolvePlanPath({repoRoot, explicitPath: args.path});
        writeLastPlanPointer({planPath: resolved.absolute, repoRoot});
        if (command === "resolve") {
            result = {path: resolved.relative, source: resolved.source};
        } else {
            result = selectNextWorkPackage(loadExecutionPlan({planPath: resolved.absolute, repoRoot}));
        }
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (isMainModule(import.meta.url)) {
    main(process.argv.slice(2)).catch((error) => {
        process.stderr.write(`${JSON.stringify({
            error: error.code ?? "PLAN_EXECUTE_ERROR",
            message: error.message,
            details: error.details ?? {},
        })}\n`);
        process.exitCode = error.code === "INVALID_ARGUMENT" ? 2 : 1;
    });
}
