import {isDeepStrictEqual} from "node:util";

import {DEFAULT_TIMEOUT_SECONDS, MAX_PROFILES, resolveMode, validIdentifiers} from "../../_shared/scripts/review-harness.mjs";

function groupLegacyEnv(values) {
    return Array.from({length: MAX_PROFILES}, (_, index) => {
        const profile = {};
        for (const field of ["harness", "model", "thinking", "mode"]) {
            const value = values[`PLAN_REVIEW_${index + 1}_${field.toUpperCase()}`]?.trim();
            if (value) { profile[field] = value; }
        }
        return profile;
    });
}

function populated(profiles) {
    return profiles.flatMap((profile, index) => {
        const fields = Object.entries(profile).filter(([, value]) => value.trim());
        return fields.length ? [[index, Object.fromEntries(fields)]] : [];
    });
}

export function settings() {
    return {fields: {
        "review.profiles": {
            accept: value => Array.isArray(value) && value.length <= MAX_PROFILES,
            default: [],
            groupLegacyEnv,
            containsPrivate(old, team) {
                const published = populated(team);
                return populated(old).some(([, profile]) =>
                    published.some(([, candidate]) => isDeepStrictEqual(candidate, profile)));
            },
            matchesLegacy(old, value) {
                const expected = populated(old);
                return isDeepStrictEqual(expected, populated(value))
                    && expected.every(([, {harness, mode, model, thinking}]) =>
                        resolveMode(harness, mode) && validIdentifiers(model, thinking)
                        && !(harness === "codex" && mode === "read-only"));
            },
        },
        "review.timeoutSeconds": {
            accept: value => Number.isSafeInteger(value) && value > 0,
            default: DEFAULT_TIMEOUT_SECONDS,
            matchesLegacy: (old, value) => (old.trim() ? Number(old) : DEFAULT_TIMEOUT_SECONDS) === value,
        },
    }};
}
