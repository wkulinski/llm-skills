const MODES = {
    codex: {"read-only": "read-only", "auto-review": "workspace-write", "full-access": "danger-full-access"},
    claude: new Set(["auto", "acceptEdits", "bypassPermissions", "dontAsk", "plan"]),
};

export const DEFAULT_TIMEOUT_SECONDS = 1200;
export const MAX_PROFILES = 3;

export function resolveMode(provider, mode) {
    if (provider === "codex" && Object.hasOwn(MODES.codex, mode)) { return MODES.codex[mode]; }
    if (provider === "claude" && MODES.claude.has(mode)) { return mode; }
    if (provider === "opencode" && ["build", "plan"].includes(mode)) { return mode; }
    return null;
}

export function validIdentifiers(model, thinking) {
    const identifier = /^[a-zA-Z0-9_][a-zA-Z0-9_.:+@-]*$/u;
    return typeof model === "string" && typeof thinking === "string"
        && model.split("/").every(part => identifier.test(part)) && identifier.test(thinking);
}

export function harnessInvocation(profile, {cwd, outputFile, prompt}) {
    const {provider, model, thinking, mode} = profile;
    if (![provider, model, thinking, mode].every(value => typeof value === "string" && value.length > 0)) {
        throw new Error("HARNESS, MODEL, THINKING and MODE are required.");
    }
    const selected = resolveMode(provider, mode);
    if (!selected) { throw new Error("Unsupported review harness or mode."); }
    if (provider === "codex") {
        return {args: ["exec", "--model", model, "-c", `model_reasoning_effort=${JSON.stringify(thinking)}`,
            "-c", 'approval_policy="never"', "--sandbox", selected, "--cd", cwd,
            "--output-last-message", outputFile, "-"], input: prompt};
    }
    if (provider === "claude") {
        return {args: ["--print", "--output-format", "json", "--model", model, "--effort", thinking,
            "--permission-mode", selected], input: prompt};
    }
    if (provider === "opencode") {
        // OpenCode calls its selected agent a mode; permission policy remains
        // the consumer's configuration, just as for Paseo's build/plan modes.
        return {args: ["run", "--format", "json", "--model", model, "--variant", thinking,
            "--agent", selected, "--dir", cwd, "--", prompt], input: ""};
    }
    throw new Error("Unsupported HARNESS; use claude, codex or opencode.");
}
