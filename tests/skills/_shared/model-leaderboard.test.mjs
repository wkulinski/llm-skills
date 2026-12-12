import {spawnSync} from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import {compareFreshProfiles, fetchFreshLeaderboard, LEADERBOARD_URL, LeaderboardError, matchProfile, parseLeaderboard}
    from "../../../.agents/skills/_shared/scripts/model-leaderboard.mjs";

import {leaderboardMessage, leaderboardResponse} from "./leaderboard-fixture.mjs";

// Displayed labels deliberately differ from local identifiers: pairing is explicit.
const entries = [["Model X (Low) — OpenCode", 40], ["Model Y (Max) — OpenCode", 25], ["Model G (Medium) — OpenCode", 35], ["Model Y (Medium) — OpenCode", 30]]
    .map(([label, totalPoints]) => ({label, totalPoints}));
const CLI_SCRIPT = fileURLToPath(new URL("../../../.agents/skills/_shared/scripts/model-leaderboard.mjs", import.meta.url));

function response(body = leaderboardMessage(entries)) {
    return Response.json(body);
}

function runCli(args, profiles) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "model-leaderboard-cli-"));
    try {
        if (profiles) {
            const config = path.join(root, ".agents/config");
            fs.mkdirSync(config, {recursive: true});
            fs.writeFileSync(path.join(config, "model-hierarchy.json"), JSON.stringify({
                version: 1, order: "strongest-to-weakest", profiles,
            }));
        }
        const fetchMarker = path.join(root, "fetch-called");
        const preloadPath = path.join(root, "synthetic-fetch.mjs");
        fs.writeFileSync(preloadPath, `import fs from "node:fs";
globalThis.fetch = async () => {
    fs.writeFileSync(${JSON.stringify(fetchMarker)}, "called");
    return Response.json(${JSON.stringify(leaderboardMessage(entries))});
};
`);
        const result = spawnSync(process.execPath, ["--import", preloadPath, CLI_SCRIPT, ...args, "--root", root], {
            encoding: "utf8",
            timeout: 10000,
        });
        return {...result, fetched: fs.existsSync(fetchMarker)};
    } finally {
        fs.rmSync(root, {recursive: true, force: true});
    }
}

afterEach(() => vi.restoreAllMocks());

describe("fresh model evidence and external profile comparison", () => {
    it.each(["recommend", "unknown"])("rejects unsupported CLI command %s before fetching", (command) => {
        const result = runCli([command]);
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(2);
        expect(result.stdout).toBe("");
        expect(JSON.parse(result.stderr)).toMatchObject({error: "INVALID_ARGUMENT"});
        expect(result.fetched).toBe(false);
    });

    it("prints benchmark rows as evidence without selecting or reordering a profile", () => {
        const result = runCli(["entries"]);
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        expect(result.stderr).toBe("");
        const evidence = JSON.parse(result.stdout);
        expect(evidence).toMatchObject({entries, source: LEADERBOARD_URL});
        expect(evidence).not.toHaveProperty("selected");
        expect(Number.isNaN(Date.parse(evidence.fetchedAt))).toBe(false);
        expect(result.fetched).toBe(true);
    });

    it("annotates the consumer hierarchy in local order without choosing a profile", () => {
        const profiles = [{model: "unknown", reasoning: "max"}, {model: "provider/model-x", reasoning: "low"}];
        const result = runCli(["entries", "--harness", "OpenCode"], profiles);
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout).profiles).toMatchObject([
            {...profiles[0], status: "missing"},
            {...profiles[1], status: "matched", label: entries[0].label, totalPoints: 40},
        ]);
    });

    it("compares labelled external profiles freshly with tolerance and controlled gaps", async () => {
        const required = {model: "G", reasoning: "medium", label: "Model G (Medium) — OpenCode"};
        const current = {model: "Z", reasoning: "max", label: "Model Z (Max) — OpenCode"};
        const rows = (totalPoints) => [{label: required.label, totalPoints: 35}, {label: current.label, totalPoints}];
        const fetchImpl = vi.fn().mockResolvedValueOnce(response(leaderboardMessage(rows(33))))
            .mockResolvedValueOnce(response(leaderboardMessage(rows(32.99))));
        expect(await compareFreshProfiles(required, current, {fetchImpl}))
            .toMatchObject({status: "compared", sufficient: true, tolerance: 2, current: {totalPoints: 33}});
        expect(await compareFreshProfiles(required, current, {fetchImpl})).toMatchObject({status: "compared", sufficient: false});
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        for (const rowsWithGap of [[rows(33)[0]], [rows(33)[1]], [rows(33)[0], {label: "Model Z (High) — OpenCode", totalPoints: 40}]]) {
            expect(await compareFreshProfiles(required, current, {fetchImpl: async () => response(leaderboardMessage(rowsWithGap))}))
                .toMatchObject({status: "decision-required", sufficient: false, reason: "label-not-found"});
        }
        const unread = vi.fn();
        expect(await compareFreshProfiles(required, {...current, label: required.label}, {fetchImpl: unread}))
            .toMatchObject({status: "decision-required", reason: "ambiguous-pairing"});
        expect(unread).not.toHaveBeenCalled();
        expect(await compareFreshProfiles(required, current, {fetchImpl: async () => { throw new Error("private"); }}))
            .toMatchObject({status: "decision-required", code: "LEADERBOARD_FETCH_FAILED"});
        await expect(compareFreshProfiles(required, {model: "Z", reasoning: "max"}, {fetchImpl: unread})).rejects.toThrow();
    });

    it("pairs only unique model, effort and harness triples, preserving variants", () => {
        const profile = {model: "provider/model-x", reasoning: "low"};
        const rows = parseLeaderboard(leaderboardMessage(entries));
        expect(matchProfile(rows, profile, "OpenCode")).toMatchObject({status: "matched", totalPoints: 40});
        expect(matchProfile(rows, profile, "Codex CLI")).toMatchObject({status: "matched", harness: "OpenCode"});
        for (const change of [{model: "model-x-lite"}, {reasoning: "high"}]) {
            expect(matchProfile(rows, {...profile, ...change}, "OpenCode").status).toBe("missing");
        }
        const duplicate = {...rows[0], label: "Model-X (Low) — OpenCode"};
        expect(matchProfile([...rows, duplicate], profile, "OpenCode").status).toBe("ambiguous");
        expect(matchProfile([{...duplicate, effortLevel: null}], profile, "OpenCode").status).toBe("missing");
    });

    it("prefers the requested tool, then the best official rank even when scores tie", () => {
        const profile = {model: "model-x", reasoning: "low"};
        const rows = parseLeaderboard(leaderboardMessage([
            {label: "Model X (High) — Cursor", totalPoints: 60},
            {label: "Model X (Low) — OpenCode", totalPoints: 50},
            {label: "Model X (Low) — Codex CLI", totalPoints: 50},
            {label: "Model X (Low) — Claude Code", totalPoints: 40},
        ])).reverse();
        expect(matchProfile(rows, profile, "Claude Code")).toMatchObject({harness: "Claude Code", totalPoints: 40});
        expect(matchProfile(rows, profile, "Cursor")).toMatchObject({harness: "OpenCode", totalPoints: 50});
    });

    it("rejects partial rankings, protocol errors, invalid rows and duplicate labels", () => {
        const message = leaderboardMessage(entries);
        const data = message.result.structuredContent;
        const row = data.rows[0];
        const withData = (patch) => ({...message, result: {structuredContent: {...data, ...patch}}});
        for (const invalid of [null, {...message, id: 2}, {...message, error: {}},
            {...message, result: {...message.result, isError: true}}, leaderboardMessage([]),
            leaderboardMessage([entries[0], entries[0]]), withData({total_rows: 201}), withData({returned_rows: 1}),
            ...[{rank: 0}, {model_name: ""}, {harness: null}, {effort_level: 5}, {total_score: "1"}, {total_score: -1}]
                .map((patch) => withData({rows: [{...row, ...patch}, ...data.rows.slice(1)]}))]) {
            expect(() => parseLeaderboard(invalid)).toThrow(LeaderboardError);
        }
    });

    it("accepts manual pairing across tools", async () => {
        const required = {model: "X", reasoning: "low", label: entries[0].label};
        const current = {model: "Y", reasoning: "max", label: "Model Y (Max) — Codex CLI"};
        const fetchImpl = async () => leaderboardResponse([entries[0], {...current, totalPoints: 100}]);
        expect(await compareFreshProfiles(required, current, {fetchImpl})).toMatchObject({sufficient: true});
    });

    it("fetches fresh evidence on every call with no-store and no filesystem writes", async () => {
        const writeSync = vi.spyOn(fs, "writeFileSync");
        const write = vi.spyOn(fs, "writeFile");
        const writeAsync = vi.spyOn(fsPromises, "writeFile");
        const fetchImpl = vi.fn().mockResolvedValueOnce(response())
            .mockResolvedValueOnce(response(leaderboardMessage(entries.map((entry) => ({...entry, totalPoints: 20})))));
        const first = await fetchFreshLeaderboard({fetchImpl});
        const second = await fetchFreshLeaderboard({fetchImpl});
        expect(first).toMatchObject({entries, source: LEADERBOARD_URL});
        expect(Number.isNaN(Date.parse(first.fetchedAt))).toBe(false);
        expect(second.entries).toMatchObject(entries.map((entry) => ({...entry, totalPoints: 20})));
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        for (const call of fetchImpl.mock.calls) {
            expect(call[0]).toBe(LEADERBOARD_URL);
            expect(JSON.parse(call[1].body)).toMatchObject({method: "tools/call", params: {
                name: "query-leaderboard", arguments: {limit: 200, best_harness_only: false, include_older_models: false},
            }});
            expect(call[1]).toMatchObject({method: "POST", cache: "no-store", signal: expect.any(AbortSignal)});
        }
        expect(first).not.toHaveProperty("selected");
        expect(first).not.toHaveProperty("html");
        expect(writeSync).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(writeAsync).not.toHaveBeenCalled();
    });

    it("reports controlled remote errors without leaking content", async () => {
        for (const fetchImpl of [async () => { throw new Error("private response"); },
            async () => ({...response(), ok: false, status: 503}),
            async () => ({...response(), headers: new Headers({"content-type": "text/html"})}),
            async () => response("private response")]) {
            const error = await fetchFreshLeaderboard({fetchImpl}).catch((error) => error);
            expect(error).toBeInstanceOf(LeaderboardError);
            expect(error.message).not.toContain("private response");
        }
        await expect(fetchFreshLeaderboard({fetchImpl: null})).rejects.toMatchObject({code: "INVALID_FETCH_IMPLEMENTATION"});
    });

    it("shares the fresh fetch boundary without persisting or leaking the raw response", async () => {
        const fetchImpl = vi.fn(async () => response());
        expect(await fetchFreshLeaderboard({fetchImpl})).toMatchObject({entries, source: LEADERBOARD_URL});
        expect(await fetchFreshLeaderboard({fetchImpl})).not.toHaveProperty("html");
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        await expect(fetchFreshLeaderboard({fetchImpl: async () => { throw new Error("private body"); }}))
            .rejects.toMatchObject({code: "LEADERBOARD_FETCH_FAILED"});
    });
});
