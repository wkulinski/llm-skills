

export function createNaming(dependencies, configuration) {

    const assertIssue = configuration.assertIssue;
    function executionSection(markdown) {
        const text = String(markdown ?? "");
        const heading = text.search(/^## Execution\s*$/m);
        if (heading === -1) {
            return "";
        }
        const rest = text.slice(heading).replace(/^## Execution[^\n]*\n?/, "");
        const end = rest.search(/^## /m);
        return end === -1 ? rest : rest.slice(0, end);
    }

    function nextUnfinishedWp(markdown) {
        const section = executionSection(markdown);
        const match = section.match(/^\s*-\s*\[\s*\]\s*(WP\d+)\b/m);
        return match ? match[1] : null;
    }

    function hasUnfinishedWp(markdown) {
        return nextUnfinishedWp(markdown) !== null;
    }

    function parsePlanHeader(markdown) {
        const text = String(markdown ?? "");
        const match = text.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/);
        if (!match) {
            return {planId: null, sourceIdentity: null};
        }
        const values = {};
        for (const line of match[1].split("\n")) {
            const entry = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
            if (!entry) {
                continue;
            }
            values[entry[1]] = entry[2].trim().replace(/^"(.*)"$/, "$1");
        }
        return {
            planId: values.plan_id ?? null,
            sourceIdentity: values.source_identity ?? null,
        };
    }

    function issueFromSourceIdentity(sourceIdentity) {
        const match = String(sourceIdentity ?? "").match(/#(\d+)\s*$/);
        return match ? Number(match[1]) : null;
    }

    function planBelongsToIssue(markdown, issue) {
        const {sourceIdentity} = parsePlanHeader(markdown);
        return issueFromSourceIdentity(sourceIdentity) === assertIssue(issue);
    }

    function nextActivity(current, candidate) {
        if (!current) {
            return candidate;
        }
        return candidate > current ? candidate : current;
    }

    return {...configuration.naming, executionSection, nextUnfinishedWp, hasUnfinishedWp, parsePlanHeader, issueFromSourceIdentity, planBelongsToIssue, nextActivity};
}
