import {readFileSync} from "node:fs";
import {normalizeConfiguration} from "../../../.agents/skills/_shared/scripts/multienv/config.mjs";

export function syntheticConfiguration(overrides = {}) {
    const data = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
    return normalizeConfiguration({...data, ...overrides, features: {...data.features, ...overrides.features}});
}
