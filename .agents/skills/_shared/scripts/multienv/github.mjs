import {isAborted} from "./signals.mjs";

export function createGitHub({exec: {exec}, registry}) {
    async function read(paths, key, args, parse, {fresh = false} = {}) {
        try {
            const cached = fresh ? null : registry.readGhCache(paths, key);
            if (cached !== null) { return cached; }
            const result = await exec("gh", args, {cwd: paths.main});
            const value = parse(JSON.parse(result.stdout));
            registry.writeGhCache(paths, key, value);
            return value;
        } catch (error) {
            if (isAborted()) { throw error; }
            throw new Error(`Cannot read GitHub (${key}): ${error.message}`, {cause: error});
        }
    }

    function field(name, valid) {
        return value => {
            if (!valid(value?.[name])) { throw new Error(`Invalid GitHub ${name} response.`); }
            return value;
        };
    }

    const readIssue = (paths, issue, name, valid, options) =>
        read(paths, `issue-${name}-${issue}`, ["issue", "view", String(issue), "--json", name], field(name, valid), options);

    async function readPullRequests(paths, branch, state, key) {
        if (!branch) { return []; }
        return read(paths, key, ["pr", "list", "--head", branch, "--state", state, "--json", "number,state,headRefOid"], value => {
            if (!Array.isArray(value) || value.some(pr => !Number.isInteger(pr?.number) || typeof pr.headRefOid !== "string")) {
                throw new Error("Invalid GitHub pull request response.");
            }
            return value;
        });
    }

    return {
        async issueTitle(paths, issue) {
            return (await readIssue(paths, issue, "title", value => typeof value === "string")).title;
        },
        async issueState(paths, issue, options) {
            return (await readIssue(paths, issue, "state", value => ["OPEN", "CLOSED"].includes(value), options)).state;
        },
        async mergedPullRequest(paths, branch, head = null) {
            const prs = await readPullRequests(paths, branch, "merged", `pr-merged-${branch}`);
            return prs.find(pr => head === null || pr.headRefOid === head) ?? null;
        },
        async pullRequest(paths, branch) {
            const prs = await readPullRequests(paths, branch, "all", `pr-list-${branch}`);
            return prs[0] ?? null;
        },
        async assignIssue(paths, issue) {
            const {assignees} = await readIssue(paths, issue, "assignees", Array.isArray);
            const viewer = await exec("gh", ["api", "user", "--jq", ".login"], {cwd: paths.main});
            if (!viewer.stdout) { throw new Error("GitHub did not return the authenticated login."); }
            if (assignees.some(item => item.login === viewer.stdout)) { return false; }
            await exec("gh", ["issue", "edit", String(issue), "--add-assignee", "@me"], {cwd: paths.main});
            return true;
        },
    };
}
