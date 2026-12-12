#!/usr/bin/env node

import {loadModelHierarchy, modelNamesMatch} from "./model-hierarchy.mjs";
import {isMainModule} from "./is-main-module.mjs";

export const LEADERBOARD_URL = "https://aicodingdaily.com/mcp/leaderboard";

export class LeaderboardError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "LeaderboardError";
        this.code = code;
    }
}

function fail(code = "INVALID_LEADERBOARD") {
    // Never include response bodies or remote error messages in diagnostics.
    throw new LeaderboardError(code, "Leaderboard comparison input is invalid or ambiguous.");
}

function requiredString(value, code) {
    if (typeof value !== "string" || !value.trim()) fail(code);
    return value.trim();
}

function points(value, code = "INVALID_LEADERBOARD") {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail(code);
    return value;
}

const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
        name: "query-leaderboard",
        arguments: {limit: 200, sort_by: "total_score", best_harness_only: false, include_older_models: false},
    },
};

export function parseLeaderboard(message) {
    const data = message?.result?.structuredContent;
    if (message?.jsonrpc !== "2.0" || message.id !== request.id || "error" in message
        || (message.result?.isError ?? false) !== false || !Array.isArray(data?.rows)
        || !data.rows.length || data.rows.length !== data.total_rows || data.rows.length !== data.returned_rows) fail();
    const seen = new Set();
    return data.rows.map((row) => {
        const model = requiredString(row?.model);
        const harness = requiredString(row.harness);
        const label = `${model} — ${harness}`;
        if (seen.has(label) || !Number.isSafeInteger(row.rank) || row.rank < 1) fail();
        seen.add(label);
        return {
            label,
            rank: row.rank,
            totalPoints: points(row.total_score),
            modelName: requiredString(row.model_name),
            effortLevel: row.effort_level === null ? null : requiredString(row.effort_level),
            harness,
        };
    });
}

// Keep version punctuation and variant suffixes. Never approximate reasoning.
function modelKey(name) {
    return name.toLowerCase().replace(/\s+/gu, "-");
}

export function matchProfile(entries, profile, harness) {
    const matches = entries.filter((entry) => entry.effortLevel?.toLowerCase() === profile.reasoning.toLowerCase()
        && (profile.label ? entry.label === profile.label : modelNamesMatch(modelKey(profile.model), modelKey(entry.modelName))));
    if (!matches.length) return {...profile, status: "missing"};
    const preferred = matches.filter((entry) => entry.harness === harness);
    const candidates = preferred.length ? preferred : matches;
    // Rank breaks score ties using the publisher's ordering. Only switch between distinct tools.
    if (new Set(candidates.map((entry) => entry.harness)).size !== candidates.length) {
        return {...profile, status: "ambiguous"};
    }
    const best = candidates.reduce((a, b) => a.rank <= b.rank ? a : b);
    return {...profile, status: "matched", harness: best.harness, label: best.label, totalPoints: best.totalPoints};
}

/** Shared live evidence boundary for planning and external environment comparisons.
 * Entries remain in memory; WP executor selection belongs to the planning agent.
 */
export async function fetchFreshLeaderboard({fetchImpl = globalThis.fetch} = {}) {
    if (typeof fetchImpl !== "function") fail("INVALID_FETCH_IMPLEMENTATION");
    try {
        const response = await fetchImpl(LEADERBOARD_URL, {
            method: "POST",
            headers: {"Content-Type": "application/json", Accept: "application/json, text/event-stream"},
            body: JSON.stringify(request),
            cache: "no-store",
            signal: AbortSignal.timeout(15000),
        });
        if (!response?.ok || response.status !== 200) fail("LEADERBOARD_HTTP_ERROR");
        if (!/^application\/json(?:\s*;|$)/i.test(response.headers?.get("content-type") ?? "")) fail("LEADERBOARD_CONTENT_TYPE");
        const entries = parseLeaderboard(await response.json());
        return {entries, source: LEADERBOARD_URL, fetchedAt: new Date().toISOString()};
    } catch (error) {
        if (error instanceof LeaderboardError) throw error;
        fail("LEADERBOARD_FETCH_FAILED");
    }
}

function normalizeProfile(value, code = "INVALID_PROFILE") {
    if (!value || typeof value !== "object") fail(code);
    return {
        model: requiredString(value.model, code),
        reasoning: requiredString(value.reasoning, code),
        ...(value.label === undefined ? {} : {label: requiredString(value.label, code)}),
    };
}

function comparisonDecision(reason, code, required, current) {
    return {status: "decision-required", sufficient: false, reason, code: code ?? null, required, current};
}

/** Resolve both profiles against a single fresh ranking. */
export async function compareFreshProfiles(required, current, {fetchImpl = globalThis.fetch, harness} = {}) {
    const requiredProfile = normalizeProfile(required);
    const currentProfile = normalizeProfile(current);
    if (typeof fetchImpl !== "function") fail("INVALID_FETCH_IMPLEMENTATION");
    if (Boolean(requiredProfile.label) !== Boolean(currentProfile.label)) fail("INVALID_PROFILE");
    if (requiredProfile.label && requiredProfile.label === currentProfile.label) {
        return comparisonDecision("ambiguous-pairing", null, requiredProfile, currentProfile);
    }
    let fetched;
    try {
        fetched = await fetchFreshLeaderboard({fetchImpl});
    } catch (error) {
        if (!(error instanceof LeaderboardError)) throw error;
        return comparisonDecision("ranking-unavailable", error.code, requiredProfile, currentProfile);
    }
    const left = matchProfile(fetched.entries, requiredProfile, harness);
    const right = matchProfile(fetched.entries, currentProfile, harness);
    if (left.status === "missing" || right.status === "missing") {
        return comparisonDecision("label-not-found", null, requiredProfile, currentProfile);
    }
    if (left.status !== "matched" || right.status !== "matched" || left.label === right.label) {
        return comparisonDecision("ambiguous-pairing", null, requiredProfile, currentProfile);
    }
    const tolerance = 2;
    const requiredPoints = left.totalPoints;
    const currentPoints = right.totalPoints;
    return {
        status: "compared",
        sufficient: currentPoints >= requiredPoints - tolerance,
        required: {...requiredProfile, label: left.label, harness: left.harness, totalPoints: requiredPoints},
        current: {...currentProfile, label: right.label, harness: right.harness, totalPoints: currentPoints},
        tolerance,
        source: fetched.source,
        fetchedAt: fetched.fetchedAt,
    };
}

function usage() {
    return [
        "Usage:",
        "  model-leaderboard.mjs entries [--harness <name> [--root <project>]]",
        "",
        "entries prints fresh evidence (label, totalPoints, source, fetchedAt); never save the rows.",
        "The planning agent chooses the lowest sufficient project hierarchy profile; this helper does not recommend one.",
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

async function main(argv) {
    const args = parseArgs(argv);
    const command = args._[0];
    if (args.help || !command) {
        process.stdout.write(`${usage()}\n`);
        return;
    }
    if (command !== "entries") {
        throw new LeaderboardError("INVALID_ARGUMENT", usage());
    }
    const harness = args.harness === undefined ? null : requiredString(args.harness, "INVALID_ARGUMENT");
    const hierarchy = harness ? loadModelHierarchy({repoRoot: args.root}) : null;
    const result = await fetchFreshLeaderboard();
    if (hierarchy) {
        result.harness = harness;
        result.profiles = hierarchy.profiles.map((profile) => matchProfile(result.entries, profile, harness));
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (isMainModule(import.meta.url)) {
    main(process.argv.slice(2)).catch((error) => {
        process.stderr.write(`${JSON.stringify({error: error.code ?? "LEADERBOARD_ERROR", message: error.message})}\n`);
        process.exitCode = error.code === "INVALID_ARGUMENT" ? 2 : 1;
    });
}
