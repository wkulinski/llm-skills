import path from "node:path";


export function createInitialization(dependencies, configuration) {
    const {checkpointInitialization, findEnvironment, readRegistry} = dependencies.registry;
    const {phase} = dependencies.progress;


    const MAX_MESSAGE_LENGTH = 1500;

    // Keeps the beginning (what failed) and the end (where tools usually put the cause).
    function shorten(message) {
        const text = String(message).trim();
        if (text.length <= MAX_MESSAGE_LENGTH) {
            return text;
        }
        const part = Math.floor(MAX_MESSAGE_LENGTH / 2);
        return `${text.slice(0, part)}\n[...]\n${text.slice(-part)}`;
    }

    async function withInitialization(paths, issue, kind, log, action, completion = {status: "ready", stage: "complete"}) {
        const previous = findEnvironment(readRegistry(paths), issue)?.initialization?.[kind];
        const state = {status: "in-progress", stage: "configuration", log: path.relative(paths.main, log), lastFailedStage: previous?.lastFailedStage ?? null};
        const step = async (stage, callback) => {
            state.stage = stage;
            await checkpointInitialization(paths, issue, kind, {...state});
            return phase(stage, callback, {kind});
        };
        try {
            await checkpointInitialization(paths, issue, kind, {...state});
            const result = await action(step);
            await checkpointInitialization(paths, issue, kind, async () => {
                Object.assign(state, typeof completion === "function" ? await completion(result) : completion);
                return {...state};
            });
            return {...result, initialization: findEnvironment(readRegistry(paths), issue).initialization};
        } catch (error) {
            state.status = "failed";
            state.lastFailedStage = state.stage;
            if (error.buildLog) {
                state.buildLog = error.buildLog;
            }
            await checkpointInitialization(paths, issue, kind, {...state}, {cleanup: true});
            const build = state.buildLog ? ` Build log: ${state.buildLog}.` : "";
            throw new Error(`Environment ${issue} failed at ${state.stage}: ${shorten(error.message)}\n  Log: ${state.log}.${build}`, {cause: error});
        }
    }

    return {withInitialization};
}
