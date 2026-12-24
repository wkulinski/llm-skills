import {matchGlob} from "./glob.mjs";

function detectActiveSections(files, config, mode) {
    const active = {};
    const runKind = mode === "full" ? "full" : "rerun";

    for (const sectionName of config.sectionOrder) {
        const section = config.sections[sectionName];
        active[sectionName] = isSectionActive(section, files, runKind);
    }

    return active;
}

function isSectionActive(section, files, runKind) {
    return sectionMatch(section, files, runKind) !== null;
}

export function sectionMatch(section, files, runKind) {
    if (!section.runOn.includes(runKind)) {
        return null;
    }

    if (section.name === "ALWAYS_FULL") {
        return runKind === "full" ? {rule: section.name} : null;
    }

    if (section.name === "ALWAYS_ON_RERUN") {
        return runKind === "rerun" && files.length > 0 ? {rule: section.name} : null;
    }

    for (const file of files) {
        const pattern = matchingPattern(section.resolvedPatterns, file);
        if (pattern !== void 0) {
            return {file, pattern};
        }
    }
    return null;
}

function matchingPattern(resolvedPatterns, filePath) {
    return resolvedPatterns.includeGitVisible
        ? "@git-visible"
        : resolvedPatterns.patterns.find((pattern) => matchGlob(pattern, filePath));
}

function matchesResolvedPatterns(resolvedPatterns, filePath) {
    return matchingPattern(resolvedPatterns, filePath) !== void 0;
}

function getActiveSectionNames(activeSections) {
    return Object.entries(activeSections)
        .filter(([, isActive]) => isActive)
        .map(([sectionName]) => sectionName);
}

export {
    detectActiveSections,
    getActiveSectionNames,
    isSectionActive,
    matchesResolvedPatterns,
};
