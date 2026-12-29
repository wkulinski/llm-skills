import { readFile } from "node:fs/promises";
import {flatten} from "../../../_shared/scripts/consumer-config.mjs";

export const DEFAULT_CONFIG = {
    version: 1,
    opencode: {
        base_url: "http://localhost:4096",
        directory: ".",
        request_timeout_ms: 120000,
        startup_timeout_ms: 30000,
        readiness_probe_timeout_ms: 2000,
        request_retry_count: 2,
        request_retry_delay_ms: 500,
    },
    collection: {
        content_mode: "compact",
        compact_text_chars: 1200,
        full_text_chars: 12000,
        max_sessions: 100,
        concurrency: 3,
    },
    privacy: {
        include_user_text: true,
        include_assistant_final_text: true,
        include_task_prompt: true,
        include_paths: true,
        include_search_queries: true,
        include_titles: false,
    },
    tool_mappings: {
        read: "read",
        grep: "search",
        glob: "search",
        find: "search",
        lsp: "search",
        search: "search",
        websearch: "web",
        webfetch: "web",
        edit: "write",
        write: "write",
        apply_patch: "write",
        patch: "write",
        bash: "shell",
        shell: "shell",
        task: "delegation",
        skill: "skill",
    },
    shell_rules: [
        { category: "verification.test", pattern: "(^|\\s)(npm|pnpm|yarn|bun)?\\s*(run\\s+)?test(:|\\s|$)|(^|\\s)(pytest|phpunit|vitest|jest)(\\s|$)" },
        { category: "verification.lint", pattern: "(^|\\s)(eslint|stylelint|ruff|phpstan|biome)(\\s|$)|\\brun\\s+lint" },
        { category: "verification.typecheck", pattern: "(^|\\s)(tsc|mypy)(\\s|$)|\\brun\\s+typecheck" },
        { category: "build.compile", pattern: "(^|\\s)(npm|pnpm|yarn|bun)?\\s*(run\\s+)?build(:|\\s|$)|(^|\\s)(make|cargo build)(\\s|$)" },
        { category: "version_control.status", pattern: "(^|\\s)git\\s+status(\\s|$)" },
        { category: "version_control.diff", pattern: "(^|\\s)git\\s+diff(\\s|$)" },
        { category: "version_control.log", pattern: "(^|\\s)git\\s+log(\\s|$)" },
        { category: "repository.search", pattern: "(^|\\s)(rg|grep|find|fd)(\\s|$)" },
    ],
    hybrid_families: [],
    reporting: {
        brief: {
            max_bytes: 14 * 1024,
            max_patterns: 5,
            max_overlap_diagnostics: 5,
            max_subagents: 10,
            max_warnings: 20,
            max_examples_per_pattern: 2,
            hints_per_example: 1,
        },
    },
    diagnostics: {
        fingerprints: {
            step_count_maxima: [1, 4, 8],
            tool_call_count_maxima: [1, 3, 7, 15],
            output_byte_maxima: [1024, 16384, 131072],
            include_neighbor_activities: true,
        },
        patterns: {
            min_occurrences: 2,
            max_examples: 3,
            max_groups: 200,
        },
        delegation_overlap: {
            max_parent_steps: 8,
            max_parent_spans: 4,
            max_elapsed_ms: 300000,
            structural_jaccard_threshold: 0.6,
            structural_sequence_threshold: 0.5,
        },
    },
};

const toolCategories = ["search", "read", "write", "shell", "delegation", "skill", "web", "version_control", "other"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = value => typeof value === "string" && value.trim() !== "";
const strings = value => Array.isArray(value) && value.every(item => typeof item === "string");

export function settings(file) {
    if (file.endsWith(".pricing.json")) {
        return {fields: {
            version: {required: true, accept: value => value === 1},
            currency: {required: true, accept: nonempty},
            metadata: {accept: object},
            models: {required: true, accept(models) {
                validatePricing({version: 1, currency: "USD", models}, file);
                return true;
            }},
        }};
    }
    const fields = {
        version: {accept: value => value === 1},
        reportsPath: {accept: nonempty, argument: true, omitEmptyLegacy: true, separateLegacySource: true},
        tool_mappings: {accept: value => object(value) && Object.values(value).every(item => toolCategories.includes(item))},
        hybrid_families: {accept: value => Array.isArray(value) && value.every(item => object(item)
            && typeof item.name === "string" && (item.primary_agents === undefined || strings(item.primary_agents))
            && (item.fallback_agents === undefined || strings(item.fallback_agents)))},
    };
    for (const section of ["privacy", "opencode", "collection"]) {
        for (const [name, defaultValue] of Object.entries(DEFAULT_CONFIG[section])) {
            fields[`${section}.${name}`] = {accept(value) {
                if (name === "content_mode") { return ["metadata", "compact", "full"].includes(value); }
                if (typeof defaultValue === "boolean") { return typeof value === "boolean"; }
                if (typeof defaultValue === "string") { return typeof value === "string"; }
                return Number.isSafeInteger(value) && value >= (name === "request_retry_count" ? 0 : 1);
            }};
        }
    }
    return {fields};
}

// Only public settings may override defaults. Internal report data belongs to each run.
export function runtimeConfig(input, file = "opencode-workflow-economics.json") {
    flatten(input, settings("opencode-workflow-economics.json").fields, file);
    const config = structuredClone(DEFAULT_CONFIG);
    for (const section of ["opencode", "collection", "privacy", "tool_mappings"]) {
        config[section] = {...config[section], ...input[section]};
    }
    config.hybrid_families = (input.hybrid_families ?? []).map(family => ({
        name: family.name,
        primary_agents: [...(family.primary_agents ?? [])],
        fallback_agents: [...(family.fallback_agents ?? [])],
    }));
    return config;
}

export async function loadConfig(path) {
    try {
        const parsed = JSON.parse(await readFile(path, "utf8"));
        return runtimeConfig(parsed, path);
    }
    catch (error) {
        if (error.code === "ENOENT")
        { return structuredClone(DEFAULT_CONFIG); }
        throw error;
    }
}
export async function loadPricing(path) {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    validatePricing(parsed, path);
    return parsed;
}

function validatePricing(value, path) {
    if (!value || typeof value !== "object" || Array.isArray(value)
        || value.version !== 1 || typeof value.currency !== "string" || value.currency.trim() === ""
        || !value.models || typeof value.models !== "object" || Array.isArray(value.models))
    { throw new Error(`Invalid pricing config: ${path}`); }

    const aliasOwners = new Map();
    for (const [modelId, model] of Object.entries(value.models)) {
        if (!model || typeof model !== "object" || Array.isArray(model))
        { throw new Error(`Invalid pricing config: ${path} (model ${modelId})`); }
        if (!Array.isArray(model.aliases) || model.aliases.some((alias) => typeof alias !== "string" || alias.trim() === ""))
        { throw new Error(`Invalid pricing config: ${path} (model ${modelId}.aliases)`); }
        for (const alias of model.aliases) {
            if (aliasOwners.has(alias) || (Object.hasOwn(value.models, alias) && alias !== modelId))
            { throw new Error(`Invalid pricing config: ${path} (duplicate model alias ${alias})`); }
            aliasOwners.set(alias, modelId);
        }
        if (![
            "ignore",
            "included_in_output",
            "separate",
        ].includes(model.reasoning_accounting)
        || ![
            "unknown",
            "excluded",
            "included",
        ].includes(model.cache_read_accounting)
        || ![
            "unknown",
            "excluded",
            "included",
        ].includes(model.cache_write_accounting))
        { throw new Error(`Invalid pricing config: ${path} (model ${modelId}.accounting)`); }
        const rates = model.prices_per_million;
        if (!rates || typeof rates !== "object" || Array.isArray(rates))
        { throw new Error(`Invalid pricing config: ${path} (model ${modelId}.prices_per_million)`); }
        for (const key of ["input", "output", "cache_read", "cache_write"]) {
            if (!isDecimalPrice(rates[key]))
            { throw new Error(`Invalid pricing config: ${path} (model ${modelId}.prices_per_million.${key})`); }
        }
        if (rates.reasoning !== undefined && !isDecimalPrice(rates.reasoning))
        { throw new Error(`Invalid pricing config: ${path} (model ${modelId}.prices_per_million.reasoning)`); }
        validateContextTiers(model.context_tiers, path, modelId);
    }
}

function validateContextTiers(value, path, modelId) {
    if (value === undefined)
    { return; }
    if (!Array.isArray(value))
    { throw new Error(`Invalid pricing config: ${path} (model ${modelId}.context_tiers)`); }
    let previousMinimum = 0n;
    for (const [index, tier] of value.entries()) {
        if (!tier || typeof tier !== "object" || Array.isArray(tier)
            || typeof tier.name !== "string" || tier.name.trim() === ""
            || !/^\d+$/.test(tier.min_context_tokens)
            || BigInt(tier.min_context_tokens) <= previousMinimum)
        { throw new Error(`Invalid pricing config: ${path} (model ${modelId}.context_tiers.${index})`); }
        previousMinimum = BigInt(tier.min_context_tokens);
        const rates = tier.prices_per_million;
        if (!rates || typeof rates !== "object" || Array.isArray(rates))
        { throw new Error(`Invalid pricing config: ${path} (model ${modelId}.context_tiers.${index}.prices_per_million)`); }
        for (const key of ["input", "output", "cache_read", "cache_write"]) {
            if (!isDecimalPrice(rates[key]))
            { throw new Error(`Invalid pricing config: ${path} (model ${modelId}.context_tiers.${index}.prices_per_million.${key})`); }
        }
        if (rates.reasoning !== undefined && !isDecimalPrice(rates.reasoning))
        { throw new Error(`Invalid pricing config: ${path} (model ${modelId}.context_tiers.${index}.prices_per_million.reasoning)`); }
    }
}

function isDecimalPrice(value) {
    return typeof value === "string" && /^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(value);
}
