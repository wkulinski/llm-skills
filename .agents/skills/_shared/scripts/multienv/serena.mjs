import {resolveAgentTool} from "./agent-runtime.mjs";

export function createSerena({exec: {exec}, index_control: {runIndexProcess}}) {
    async function launch(paths, worktree) {
        const tool = await resolveAgentTool(exec, paths.main, "serena");
        return runIndexProcess(worktree, "serena", tool, ["start-mcp-server", "--context", "ide", "--project", worktree,
            "--enable-web-dashboard", "false", "--open-web-dashboard", "false", "--enable-gui-log-window", "false"]);
    }
    return {launch};
}
