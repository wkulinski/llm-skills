import {mkdir, writeFile, link, unlink} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {assertLocksHeld, assertNotAborted} from "./signals.mjs";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import {assertRepositoryFilePath, persistentAgentDirectory, resolveArtifactCacheRoot} from "../artifact-path.mjs";
import {parseExecutionContract, parsePlanDocument} from "../task-plan/validate.mjs";

export function planExecution(content) {
    const {body, errors: headerErrors} = parsePlanDocument(content.replaceAll("\r\n", "\n"));
    const {items, errors} = parseExecutionContract(body);
    return {next: items.find(item => !item.completed)?.id ?? null, invalid: Boolean(headerErrors.length || errors.length || !items.length)};
}

export function nextUnfinishedWp(content) {
    return planExecution(content).next;
}

export const PLANS_DIRECTORY = "docs/plans";
const planPointer = root => path.join(persistentAgentDirectory("plan-execute", root), "last-plan.txt");

function regularFile(filename) {
    try {
        const stat = lstatSync(filename);
        return stat.isFile() && !stat.isSymbolicLink();
    } catch (error) {
        if (error.code !== "ENOENT") { throw error; }
        return false;
    }
}

export function readPlanPointer(root) {
    const filename = planPointer(root);
    if (!regularFile(filename)) {
        return null;
    }
    const value = readFileSync(assertRepositoryFilePath(filename, root), "utf8").trim();
    return /^docs\/plans\/[^/\\\r\n]+\.md$/.test(value) ? value : null;
}

function atomicWrite(filename, content) {
    mkdirSync(path.dirname(filename), {recursive: true});
    const temporary = `${filename}.${process.pid}.${Date.now()}.tmp`;
    const descriptor = openSync(temporary, "wx", 0o600);
    try {
        writeFileSync(descriptor, content);
    } finally {
        closeSync(descriptor);
    }
    renameSync(temporary, filename);
}

export function writePlanPointer(root, relative) {
    atomicWrite(assertRepositoryFilePath(planPointer(root), root), `${relative}\n`);
}

export function removePlanPointer(root) {
    const filename = planPointer(root);
    if (existsSync(filename)) {
        unlinkSync(filename);
    }
}

export function planEntries(root, isTracked = () => false) {
    const directory = path.join(root, PLANS_DIRECTORY);
    if (!existsSync(directory)) {
        return [];
    }
    if (lstatSync(path.join(root, "docs")).isSymbolicLink() || !lstatSync(directory).isDirectory()) {
        throw new Error("Plans directory must belong to its checkout.");
    }
    return readdirSync(directory).filter(name => name.endsWith(".md")).map(name => {
        const relative = `${PLANS_DIRECTORY}/${name}`;
        const filename = path.join(directory, name);
        if (!regularFile(filename)) {
            return null;
        }
        const content = readFileSync(assertRepositoryFilePath(filename, root), "utf8");
        const {metadata} = parsePlanDocument(content.replaceAll("\r\n", "\n"));
        const sourceIdentity = metadata.source_identity ?? null;
        const issue = String(sourceIdentity ?? "").match(/#([1-9]\d*)\s*$/)?.[1];
        const planId = metadata.plan_id;
        return {
            relative,
            filename,
            content,
            planId: typeof planId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(planId) ? planId : null,
            sourceIdentity,
            issue: issue ? Number(issue) : null,
            tracked: isTracked(relative),
        };
    }).filter(Boolean);
}

export function plansForIssue(entries, issue) {
    return entries.filter(entry => entry.issue === Number(issue));
}

export function plansWithoutIssue(entries) {
    return entries.filter(entry => entry.issue === null);
}

export function artifactPath(root, planId) {
    return path.join(persistentAgentDirectory("task-plan", root), planId);
}

function assertMissing(filename, label) {
    if (existsSync(filename)) {
        throw new Error(`Cannot move ${label}; target already exists: ${filename}`);
    }
}

function moveEntry(source, target) {
    mkdirSync(path.dirname(target), {recursive: true});
    renameSync(source, target);
}

export function movePlansToWorktree(mainRoot, worktreeRoot, issue, isTracked) {
    const entries = plansForIssue(planEntries(mainRoot, isTracked), issue).filter(entry => !entry.tracked);
    for (const entry of entries) {
        assertMissing(assertRepositoryFilePath(entry.relative, worktreeRoot), "plan");
        if (entry.planId) {
            assertMissing(artifactPath(worktreeRoot, entry.planId), "plan artifact");
        }
    }
    const pointer = readPlanPointer(mainRoot);
    if (pointer && entries.some(entry => entry.relative === pointer)) {
        const existing = readPlanPointer(worktreeRoot);
        if (existing && existing !== pointer) {
            throw new Error("Cannot move last-plan pointer; worktree has a different pointer.");
        }
    }
    const moved = [];
    for (const entry of entries) {
        moveEntry(entry.filename, path.join(worktreeRoot, entry.relative));
        if (entry.planId && existsSync(artifactPath(mainRoot, entry.planId))) {
            moveEntry(artifactPath(mainRoot, entry.planId), artifactPath(worktreeRoot, entry.planId));
        }
        moved.push(entry.relative);
    }
    let pointerMoved = false;
    if (pointer && moved.includes(pointer)) {
        writePlanPointer(worktreeRoot, pointer);
        removePlanPointer(mainRoot);
        pointerMoved = true;
    }
    return {moved, pointerMoved};
}

function assertCompatible(source, target) {
    if (!existsSync(target)) { return; }
    const original = lstatSync(source), destination = lstatSync(target);
    if (original.isSymbolicLink() || destination.isSymbolicLink() || original.isDirectory() !== destination.isDirectory()) {
        throw new Error(`Cannot restore; target already exists with conflicting type: ${target}`);
    }
    if (original.isDirectory()) {
        readdirSync(target).forEach(name => {
            if (!existsSync(path.join(source, name))) { throw new Error(`Cannot restore; target already exists with extra content: ${target}`); }
            assertCompatible(path.join(source, name), path.join(target, name));
        });
    } else if (!original.isFile() || !readFileSync(source).equals(readFileSync(target))) {
        throw new Error(`Cannot restore; target already exists with different bytes: ${target}`);
    }
}

async function copyRecoverable(source, target, temporaryDirectory) {
    assertNotAborted(); assertLocksHeld();
    assertCompatible(source, target);
    const info = lstatSync(source);
    if (info.isSymbolicLink()) { throw new Error(`Cannot recover a symlink: ${source}`); }
    if (info.isDirectory()) {
        await mkdir(target, {recursive: true, mode: 0o700});
        for (const name of readdirSync(source)) { await copyRecoverable(path.join(source, name), path.join(target, name), temporaryDirectory); }
    } else if (!existsSync(target)) {
        await mkdir(path.dirname(target), {recursive: true, mode: 0o700});
        await mkdir(temporaryDirectory, {recursive: true, mode: 0o700});
        const temporary = path.join(temporaryDirectory, `${randomUUID()}.copy`);
        await writeFile(temporary, readFileSync(source), {mode: 0o600, flag: "wx"});
        try { assertNotAborted(); assertLocksHeld(); await link(temporary, target); } finally { await unlink(temporary); }
    }
}

export function assertPlansRestorable(mainRoot, worktreeRoot, isTracked) {
    const entries = planEntries(worktreeRoot, isTracked).filter(entry => !entry.tracked);
    for (const entry of entries) {
        assertCompatible(entry.filename, assertRepositoryFilePath(entry.relative, mainRoot));
        if (entry.planId && existsSync(artifactPath(worktreeRoot, entry.planId))) {
            assertCompatible(artifactPath(worktreeRoot, entry.planId), artifactPath(mainRoot, entry.planId));
        }
    }
    return entries;
}

export async function restorePlansFromWorktree(mainRoot, worktreeRoot, isTracked, observe = () => { return; }) {
    const entries = assertPlansRestorable(mainRoot, worktreeRoot, isTracked), moved = [];
    if (!entries.length) { return {moved, pointerMoved: false}; }
    const temporaryDirectory = path.join(resolveArtifactCacheRoot(mainRoot), "plan-recovery");
    for (const entry of entries) {
        await copyRecoverable(entry.filename, path.join(mainRoot, entry.relative), temporaryDirectory);
        if (entry.planId && existsSync(artifactPath(worktreeRoot, entry.planId))) {
            await copyRecoverable(artifactPath(worktreeRoot, entry.planId), artifactPath(mainRoot, entry.planId), temporaryDirectory);
        }
        await observe("plans:after-copy");
        assertNotAborted(); assertLocksHeld();
        // Artifact sources stay until worktree removal; partial directory deletion
        // must never make a complete destination look like an unrelated collision.
        await unlink(entry.filename);
        moved.push(entry.relative);
    }
    return {moved, pointerMoved: false};
}
