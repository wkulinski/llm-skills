#!/usr/bin/env node

import fs from "node:fs";

import {isMainModule} from "../is-main-module.mjs";

const DIMENSION_KEYS = Object.freeze(["dependencies", "logic", "discovery", "verification"]);
const DIMENSION_LABELS = Object.freeze({
    dependencies: "Dependencies",
    logic: "Logic",
    discovery: "Discovery",
    verification: "Verification",
});
const RISK_FLOORS = Object.freeze({
    none: null,
    authorization: "hard",
    "irreversible-migration": "hard",
    "concurrent-financial": "very-hard",
});
const LEVEL_ORDERS = Object.freeze({simple: 0, moderate: 1, hard: 2, "very-hard": 3});
const PLACEHOLDER_VALUE = /^(?:none|n\/a|not applicable|unknown|unspecified|tbd|todo|placeholder)$/i;
const DIFFICULTY_MARKER = /^-\s+Difficulty:/;
const DIFFICULTY_MARKER_VALUE = /^-\s+Difficulty:\s*(.*)$/;

export class DifficultyError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = "DifficultyError";
        this.code = code;
        this.details = details;
    }
}

/**
 * Assess one work package against the difficulty rubric.
 *
 * Pure: no filesystem or network access. Invalid rubric input throws
 * `DifficultyError` with a stable code. The returned level never falls below
 * the level implied by the rubric sum; a risk floor only raises it.
 *
 * @param {{dependencies: {score: number, rationale: string}, logic: {score: number, rationale: string},
 *   discovery: {score: number, rationale: string}, verification: {score: number, rationale: string},
 *   risk: string}} input
 * @returns {{score: number, level: string}}
 */
export function assessDifficulty(input) {
    const rubric = normalizeRubric(input);
    const score = DIMENSION_KEYS.reduce((total, key) => total + rubric[key].score, 0);
    const level = maxLevel(levelForScore(score), RISK_FLOORS[rubric.risk]);
    return {score, level};
}

/**
 * Parse the versioned difficulty block of one work package.
 *
 * Only real (non-fenced) top-level markers are recognized, and only the nested
 * children that follow the marker belong to the block; a normal top-level
 * `- Verification:` package field is never consumed. `present` is true even for
 * a wrong or empty marker, so legacy detection cannot mask it. `assessment` is
 * set only when the whole block is valid.
 *
 * @param {string} body
 * @returns {{present: boolean, errors: string[], assessment: {score?: number, level: string, rationale: string}|null, version?: string}}
 */
export function parsePackageDifficulty(body) {
    const lines = nonFencedLines(String(body ?? "").split("\n"));
    const markerIndexes = lines
        .map((line, index) => (DIFFICULTY_MARKER.test(line.text) ? index : -1))
        .filter((index) => index >= 0);
    if (markerIndexes.length === 0) {
        return {present: false, errors: [], assessment: null};
    }

    const errors = [];
    if (markerIndexes.length > 1) {
        errors.push("Difficulty contains duplicate markers; each work package allows exactly one Difficulty block.");
    }
    const markerIndex = markerIndexes[0];
    const version = lines[markerIndex].text.match(DIFFICULTY_MARKER_VALUE)?.[1]?.trim() ?? "";
    if (version !== "v1" && version !== "v2") {
        errors.push(`Difficulty version must be v1 or v2, received: ${version === "" ? "empty" : version}.`);
    }

    const children = new Map();
    let lastLabel;
    for (const {text} of difficultyChildren(lines, markerIndex)) {
        const child = text.match(/^\s+-\s+([^:]+):\s*(.*)$/);
        if (!child) {
            if (lastLabel === "Rationale" && !/^\s*[-*+]\s/.test(text)) {
                children.set(lastLabel, (children.get(lastLabel) + " " + text.trim()).trim());
            } else if (version === "v2") {
                errors.push("Invalid Difficulty continuation.");
            }
            continue;
        }
        const label = child[1].trim();
        lastLabel = label;
        if (version === "v2" && !["Level", "Rationale"].includes(label)) {
            errors.push("Unknown Difficulty field: " + label);
        }
        if (children.has(label)) {
            errors.push(`Difficulty contains a duplicate ${label} field.`);
            continue;
        }
        children.set(label, child[2].trim());
    }

    const level = children.get("Level")?.toLowerCase() ?? "";
    const rationale = children.get("Rationale");
    if (!isConcreteValue(rationale)) {
        errors.push("Difficulty requires a concrete Rationale.");
    }
    if (version === "v2") {
        if (!Object.hasOwn(LEVEL_ORDERS, level)) {
            errors.push("Difficulty Level must be simple, moderate, hard or very-hard.");
        }
        return {present: true, version, errors, assessment: errors.length ? null : {level, rationale}};
    }
    if (!level) {
        errors.push("Difficulty is missing required field: Level.");
    }

    const rubric = {};
    for (const key of DIMENSION_KEYS) {
        const label = DIMENSION_LABELS[key];
        if (!children.has(label)) {
            errors.push(`Difficulty is missing required field: ${label}.`);
            continue;
        }
        const dimension = parseDimensionValue(label, children.get(label));
        if (dimension.error) {
            errors.push(dimension.error);
            continue;
        }
        rubric[key] = {score: dimension.score, rationale: dimension.rationale};
    }

    let risk = null;
    if (!children.has("Risk floor")) {
        errors.push("Difficulty is missing required field: Risk floor.");
    } else {
        const candidate = normalizeRisk(children.get("Risk floor"));
        if (candidate === null) {
            errors.push(`Difficulty Risk floor must be one of: ${Object.keys(RISK_FLOORS).join(", ")}.`);
        } else {
            risk = candidate;
        }
    }

    if (errors.length > 0) {
        return {present: true, errors: [...new Set(errors)], assessment: null};
    }

    const assessment = assessDifficulty({...rubric, risk});
    if (level !== assessment.level) {
        return {
            present: true,
            errors: [`Difficulty Level must match the computed level: ${assessment.level}.`],
            assessment: null,
        };
    }
    return {present: true, version, errors: [], assessment: {...assessment, rationale}};
}

function normalizeRubric(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new DifficultyError(
            "INVALID_DIFFICULTY_RUBRIC",
            "Difficulty assessment must be an object with dependencies, logic, discovery, verification and risk.",
        );
    }
    const rubric = {};
    for (const key of DIMENSION_KEYS) {
        rubric[key] = normalizeDimension(input[key], DIMENSION_LABELS[key]);
    }
    const risk = normalizeRisk(input.risk);
    if (risk === null) {
        throw new DifficultyError(
            "INVALID_DIFFICULTY_RISK",
            `Difficulty risk floor must be one of: ${Object.keys(RISK_FLOORS).join(", ")}.`,
        );
    }
    rubric.risk = risk;
    return rubric;
}

function normalizeDimension(value, label) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new DifficultyError("INVALID_DIFFICULTY_RUBRIC", `Difficulty ${label} must be an object with score and rationale.`);
    }
    if (!isValidScore(value.score)) {
        throw new DifficultyError("INVALID_DIFFICULTY_SCORE", `Difficulty ${label} score must be an integer from 0 to 2.`);
    }
    if (!isConcreteValue(value.rationale)) {
        throw new DifficultyError("INVALID_DIFFICULTY_RATIONALE", `Difficulty ${label} requires a concrete non-empty rationale.`);
    }
    return {score: value.score, rationale: value.rationale.trim()};
}

function normalizeRisk(value) {
    if (typeof value !== "string") {
        return null;
    }
    const candidate = value.trim().toLowerCase();
    return Object.hasOwn(RISK_FLOORS, candidate) ? candidate : null;
}

function parseDimensionValue(label, value) {
    const match = value.match(/^([0-9]+)\s+[—-]\s*(.+)$/);
    if (!match) {
        return {error: `Difficulty ${label} must use "<score> — <rationale>".`};
    }
    const score = Number(match[1]);
    if (!isValidScore(score)) {
        return {error: `Difficulty ${label} score must be an integer from 0 to 2.`};
    }
    const rationale = match[2].trim();
    if (!isConcreteValue(rationale)) {
        return {error: `Difficulty ${label} requires a concrete rationale.`};
    }
    return {score, rationale};
}

function isValidScore(score) {
    return Number.isInteger(score) && score >= 0 && score <= 2;
}

export function isConcreteValue(value) {
    if (typeof value !== "string" || value.trim() === "") {
        return false;
    }
    const text = value.trim().replace(/[.!;…\s]+$/, "");
    return text.length > 0 && !PLACEHOLDER_VALUE.test(text);
}

function levelForScore(score) {
    if (score <= 2) {
        return "simple";
    }
    if (score <= 4) {
        return "moderate";
    }
    if (score <= 6) {
        return "hard";
    }
    return "very-hard";
}

function maxLevel(left, right) {
    if (right === null) {
        return left;
    }
    return LEVEL_ORDERS[left] >= LEVEL_ORDERS[right] ? left : right;
}

// A blank line can separate paragraphs of the same indented rationale.
function* difficultyChildren(lines, markerIndex) {
    for (let i = markerIndex + 1; i < lines.length; i += 1) {
        const line = lines[i];
        if (line.text.trim() === "") {
            continue;
        }
        if (!/^\s/.test(line.text)) {
            break;
        }
        yield line;
    }
}

export function withoutPackageDifficulty(body) {
    const source = body.split("\n");
    const lines = nonFencedLines(source);
    for (const [index, line] of lines.entries()) {
        if (DIFFICULTY_MARKER.test(line.text)) {
            source[line.index] = null;
            for (const child of difficultyChildren(lines, index)) {
                source[child.index] = null;
            }
        }
    }
    return source.filter(line => line !== null).join("\n");
}

/**
 * Lines outside fenced code blocks (backticks or tildes), with the same fence
 * rules as task-plan validation. A single pass also keeps detection bounded.
 */
function nonFencedLines(source) {
    const lines = [];
    let open = null;
    for (const [index, line] of source.entries()) {
        if (open === null) {
            const opening = line.match(/^\s*(`{3,}|~{3,})/);
            if (opening) {
                open = {character: opening[1][0], length: opening[1].length};
            } else {
                lines.push({text: line, index});
            }
        } else if (new RegExp(`^\\s*${open.character}{${open.length},}\\s*$`).test(line)) {
            open = null;
        }
    }
    return lines;
}

function causeDetails(error) {
    return {cause: error instanceof Error ? error.message : String(error)};
}

function usage() {
    return [
        "Usage:",
        "  difficulty.mjs assess --body <file|->",
        "",
        "assess reads one work package body with its Difficulty: v1 or v2 block and prints",
        "the level and rationale (also the legacy v1 score); it does not select an executor profile.",
    ].join("\n");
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
        const next = argv[index + 1];
        if (typeof next === "undefined" || next.startsWith("--")) {
            result[key] = true;
        } else {
            result[key] = next;
            index += 1;
        }
    }
    return result;
}

function main(argv) {
    const args = parseArgs(argv);
    const command = args._[0];
    if (args.help || !command) {
        process.stdout.write(`${usage()}\n`);
        return;
    }
    if (command !== "assess" || typeof args.body !== "string") {
        throw new DifficultyError("INVALID_ARGUMENT", usage());
    }
    let body;
    try {
        body = fs.readFileSync(args.body === "-" ? 0 : args.body, "utf8");
    } catch (error) {
        throw new DifficultyError("INVALID_ARGUMENT", "Work package body must be a readable file or stdin.", causeDetails(error));
    }
    const parsed = parsePackageDifficulty(body);
    if (!parsed.present) {
        throw new DifficultyError("DIFFICULTY_MISSING", "Work package body does not contain a Difficulty: v1 or v2 block.");
    }
    if (parsed.errors.length > 0) {
        throw new DifficultyError("INVALID_DIFFICULTY", parsed.errors.join(" "), {errors: parsed.errors});
    }
    process.stdout.write(`${JSON.stringify(parsed.assessment, null, 2)}\n`);
}

if (isMainModule(import.meta.url)) {
    try {
        main(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`${JSON.stringify({error: error.code ?? "DIFFICULTY_ERROR", message: error.message})}\n`);
        process.exitCode = error.code === "INVALID_ARGUMENT" ? 2 : 1;
    }
}
