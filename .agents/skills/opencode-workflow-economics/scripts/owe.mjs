#!/usr/bin/env node
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {randomUUID} from "node:crypto";
import {discoverConsumerConfig, expandSettings, readConfigText, readConsumerConfig} from "../../_shared/scripts/consumer-config.mjs";
import {resolveArtifactCacheRoot} from "../../_shared/scripts/artifact-path.mjs";
import {isMainModule} from "../../_shared/scripts/is-main-module.mjs";
import { collectBundle } from "./lib/collector.mjs";
import { runtimeConfig, settings } from "./lib/config.mjs";
import { OpenCodeReader } from "./lib/opencode.mjs";
import { parseSince } from "./lib/util.mjs";
import { createClient } from "./lib/client.mjs";
import { writeLayeredReport, writeUnavailableReport } from "./lib/report-files.mjs";
import { listReportItems, readReportBrief, showReportItem } from "./lib/report-query.mjs";
import { withManagedServer } from "./lib/server.mjs";

async function main() {
    const args = parseArgs(process.argv.slice(2));

    switch (args.command) {
        case "prepare":
            await prepare(args);
            return;
        case "inspect":
            await inspect(args);
            return;
        case "list":
            await list(args);
            return;
        case "brief":
            await brief(args);
            return;
        case "show":
            await show(args);
            return;
        case "doctor":
            await doctor(args);
            return;
        case "init":
            await init(args);
            return;
        case "help":
        case "--help":
        case "-h":
        case "":
            printHelp();
            return;
        default:
            throw new Error(`Unknown command: ${args.command}`);
    }
}

async function prepare(args) {
    const cwd = resolve(flagOne(args, "directory") ?? process.cwd());
    assertNoRemovedOutputFlags(args);
    const {config, analysisDir} = await reportSettings(args, cwd);
    const {values: pricing} = await readSettings(args, cwd, "pricing");
    const sessions = flagMany(args, "session");
    const sinceLabel = flagOne(args, "since") ?? "30d";
    const contentMode = parseContentMode(flagOne(args, "content") ?? config.collection.content_mode);
    try {
        await withManagedServer({
            base_url: config.opencode.base_url,
            directory: config.opencode.directory,
            cwd: config.opencode.directory,
            mode: flagOne(args, "server") ?? "auto",
            startup_timeout_ms: config.opencode.startup_timeout_ms,
            probe_timeout_ms: config.opencode.readiness_probe_timeout_ms,
        }, async ({base_url}) => {
            const client = createClient(base_url, {
                timeoutMs: config.opencode.request_timeout_ms,
                retryCount: config.opencode.request_retry_count,
                retryDelayMs: config.opencode.request_retry_delay_ms,
            });
            const bundle = await collectBundle(client, config, pricing, {
                since_ms: sessions.length > 0 ? null : parseSince(sinceLabel),
                since_label: sessions.length > 0 ? null : sinceLabel,
                session_ids: sessions,
                limit: numberFlag(args, "limit", config.collection.max_sessions),
                content_mode: contentMode,
            });
            const reportOptions = { analysis_dir: analysisDir, brief: config.reporting.brief };
            const report = await writeLayeredReport(bundle, reportOptions);
            console.log(`OWE report: ${report.report_path}`);
            console.log("OWE brief: owe brief");
            console.log(`OWE details: ${report.analysis_dir} (${report.detail_counts.patterns} patterns, ${report.detail_counts.overlaps} overlaps, ${report.detail_counts.roots} roots)`);
            console.log(`Roots: ${bundle.summary.root_sessions}; steps: ${bundle.summary.model_steps}; delegations: ${bundle.summary.delegations}; fallback attempts: ${bundle.summary.fallback_attempts}`);
            console.log(`Estimated reading size: brief ${report.report_sizes.estimated_brief_tokens} tokens; report ${report.report_sizes.estimated_report_tokens} tokens`);
            if (bundle.warnings.length > 0) { console.log(`Warnings: ${bundle.warnings.join(", ")}`); }
        });
    } catch (error) {
        const report = await writeUnavailableReport({
            analysis_dir: analysisDir,
            reason: error instanceof Error ? error.message : String(error),
            phase: "server_or_collection",
            requested_sessions: sessions,
        });
        console.error(`OWE status: COST_UNAVAILABLE (${report.report_path})`);
        process.exitCode = 2;
    }
}

async function inspect(args) {
    const sessionId = args.positionals[0];
    if (!sessionId) { throw new Error("Usage: node .agents/skills/opencode-workflow-economics/scripts/owe.mjs inspect <session-id> [options]"); }
    args.flags.set("session", [sessionId]);
    if (!args.flags.has("content")) { args.flags.set("content", ["full"]); }
    args.inspectId = sessionId;
    await prepare(args);
}

async function list(args) {
    const type = args.positionals[0];
    if (!type) { throw new Error("Usage: owe list patterns|overlaps|roots|subagents|models|activities [options]"); }
    const cwd = resolve(flagOne(args, "directory") ?? process.cwd());
    const {analysisDir} = await reportSettings(args, cwd);
    const output = await listReportItems({
        analysis_dir: analysisDir,
        type,
        limit: numberFlag(args, "limit", 20),
        sort: flagOne(args, "sort"),
        view: flagOne(args, "view"),
        diagnostic: flagOne(args, "diagnostic"),
        json: hasFlag(args, "json"),
        max_bytes: numberFlag(args, "max-bytes", 8 * 1024),
    });
    process.stdout.write(output);
}

async function brief(args) {
    const cwd = resolve(flagOne(args, "directory") ?? process.cwd());
    const {config, analysisDir} = await reportSettings(args, cwd);
    process.stdout.write(await readReportBrief(analysisDir, config.reporting.brief));
}

async function show(args) {
    const type = args.positionals[0];
    const id = args.positionals[1];
    if (!type || !id) { throw new Error("Usage: owe show pattern|overlap|root <id> [--json]"); }
    const cwd = resolve(flagOne(args, "directory") ?? process.cwd());
    const {analysisDir} = await reportSettings(args, cwd);
    const output = await showReportItem({
        analysis_dir: analysisDir,
        type,
        id,
        json: hasFlag(args, "json"),
        max_bytes: numberFlag(args, "max-bytes", 16 * 1024),
        max_spans: numberFlag(args, "max-spans", 20),
    });
    process.stdout.write(output);
}

async function doctor(args) {
    const cwd = resolve(flagOne(args, "directory") ?? process.cwd());
    const {config, sources} = await reportSettings(args, cwd);
    const pricing = await readSettings(args, cwd, "pricing");
    await withManagedServer({
        base_url: config.opencode.base_url,
        directory: config.opencode.directory,
        cwd: config.opencode.directory,
        mode: flagOne(args, "server") ?? "auto",
    }, async ({base_url}) => {
        const client = await createClient(base_url);
        const reader = new OpenCodeReader(client, config.opencode.directory);
        const sessions = await reader.listSessions();
        console.log("OWE doctor: ok");
        console.log(`OpenCode: ${base_url}`);
        console.log(`Directory: ${config.opencode.directory}`);
        console.log(`Visible sessions: ${sessions.length}`);
        console.log(`Config: ${sources.join(", ") || "defaults"}`);
        console.log(`Pricing: ${pricing.sources.join(", ")}`);
    });
}

const skill = "opencode-workflow-economics";
const declaration = discoverConsumerConfig(skill);

async function readSettings(args, directory, flag) {
    const operation = flag === "pricing" ? "estimate" : "report";
    const file = declaration.files.find(spec => Object.hasOwn(spec.operations, operation)).name;
    const keys = Object.keys(settings(file).fields);
    const result = await readConsumerConfig({skill, file, operation, keys, directory, filePath: flagOne(args, flag) ?? undefined});
    return {values: expandSettings(result.values), sources: [...new Set(Object.values(result.sources))]};
}

export function defaultAnalysisDir(cwd) {
    return resolve(resolveArtifactCacheRoot(cwd), "owc");
}

async function reportSettings(args, cwd) {
    const {values, sources} = await readSettings(args, cwd, "config");
    const config = runtimeConfig(values);
    config.opencode.base_url = flagOne(args, "base-url") ?? config.opencode.base_url;
    config.opencode.directory = resolve(cwd, flagOne(args, "project") ?? config.opencode.directory);
    const base = resolve(cwd, flagOne(args, "analysis-dir") ?? values.reportsPath ?? defaultAnalysisDir(cwd));
    const analysisDir = args.inspectId ? resolve(base, `inspect-${safeId(args.inspectId)}`) : base;
    return {config, sources, analysisDir};
}

async function init(args) {
    const force = hasFlag(args, "force");
    const cwd = resolve(flagOne(args, "directory") ?? process.cwd());
    for (const spec of declaration.files) {
        const destination = resolve(cwd, spec.project);
        // Reject links before creating directories or replacing an existing file.
        if (readConfigText(destination) !== undefined && !force) {
            console.log(`Preserved existing: ${destination}`);
            continue;
        }
        await mkdir(resolve(cwd, ".agents/config"), {recursive: true});
        const data = await readFile(resolve(import.meta.dirname, "..", spec.template));
        const temporary = force ? `${destination}.${randomUUID()}.tmp` : destination;
        await writeFile(temporary, data, {mode: 0o600, flag: "wx"});
        if (force) {
            try { await rename(temporary, destination); }
            finally { await rm(temporary, {force: true}); }
        }
        console.log(`OWE ${spec.name}: ${destination}`);
    }
}

function parseArgs(values) {
    const command = values.shift() ?? "";
    const flags = new Map();
    const positionals = [];
    for (let index = 0; index < values.length; index += 1) {
        const value = values[index];
        if (!value.startsWith("--")) {
            positionals.push(value);
            continue;
        }
        const [rawName, inline] = value.slice(2).split("=", 2);
        const next = values[index + 1];
        const flagValue = inline ?? (next && !next.startsWith("--") ? (index += 1, next) : "true");
        const flagValues = flags.get(rawName) ?? [];
        flagValues.push(flagValue);
        flags.set(rawName, flagValues);
    }
    return { command, positionals, flags };
}

function flagOne(args, name) {
    return args.flags.get(name)?.at(-1) ?? null;
}

function flagMany(args, name) {
    return args.flags.get(name) ?? [];
}

function hasFlag(args, name) {
    return args.flags.has(name);
}

function assertNoRemovedOutputFlags(args) {
    for (const name of ["out", "summary", "index", "no-full-bundle"]) {
        if (args.flags.has(name)) { throw new Error(`Unsupported option --${name}; OWE writes only report.json.`); }
    }
}

function numberFlag(args, name, fallback) {
    const value = flagOne(args, name);
    if (!value) { return fallback; }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) { throw new Error(`Invalid --${name}: ${value}`); }
    return parsed;
}

function parseContentMode(value) {
    if (value === "metadata" || value === "compact" || value === "full") { return value; }
    throw new Error(`Invalid --content: ${value}`);
}

function safeId(value) {
    return value.replace(/[^A-Za-z0-9._-]/g, "-");
}

function printHelp() {
    console.log(`OWE — OpenCode Workflow Economics

Prepare layered OpenCode workflow diagnostics for agent-led delegation analysis.

Commands:
  node .agents/skills/opencode-workflow-economics/scripts/owe.mjs init [--force]
  node .agents/skills/opencode-workflow-economics/scripts/owe.mjs doctor [--base-url URL] [--project PATH] [--server auto|existing]
  node .agents/skills/opencode-workflow-economics/scripts/owe.mjs prepare [--since 30d] [--session ID]... [--content metadata|compact|full] [--server auto|existing]
  node .agents/skills/opencode-workflow-economics/scripts/owe.mjs inspect <session-id> [--content full]
  node .agents/skills/opencode-workflow-economics/scripts/owe.mjs brief
  node .agents/skills/opencode-workflow-economics/scripts/owe.mjs list patterns|overlaps|roots|subagents|models|activities [options]
  node .agents/skills/opencode-workflow-economics/scripts/owe.mjs show pattern|overlap|root <id> [--json]

Reporting:
  --analysis-dir PATH  Canonical report directory; takes precedence over reportsPath and the default below

Navigation options:
  --sort total-cost|frequency|median-cost|cost|created
  --view VIEW          Pattern view, e.g. high-cost-read-only
  --diagnostic NAME    Filter overlap diagnostics
  --limit N            Maximum rows
  --max-bytes N        Text projection byte budget (list default: 8192; root default: 16384)
  --max-spans N        Maximum spans/delegations in text root output (default: 20)
  --json               Return machine-readable detail/list output

  Common options:
  --directory PATH   Project root for both file pairs and relative paths (default: cwd)
  --project PATH     OpenCode project directory (default from config)
  --config PATH      Replace .agents/config/opencode-workflow-economics[.local].json
  --pricing PATH     Replace .agents/config/opencode-workflow-economics.pricing[.local].json
  --base-url URL     Running OpenCode server (default: http://localhost:4096)
  --server MODE      Server lifecycle: auto (default) or existing

  Default analysis directory:
  <CACHE_PATH>/owc, where <CACHE_PATH> is the consumer project's cache resolved
  from paths.cache in _shared.json or _shared.local.json (default: var/agent/cache).
  reportsPath overrides this default; --analysis-dir overrides both.
`);
}

if (isMainModule(import.meta.url)) {
    main().catch((error) => {
        console.error(`owe: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}
