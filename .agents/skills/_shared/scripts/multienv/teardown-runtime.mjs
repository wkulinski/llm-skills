export function createRuntimeTeardown({index_control}) {
    async function stopPrivateWorkers(root, {destroy = false} = {}) {
        if (index_control.privateWorkers(root).length) {
            await index_control.stopIndexProcesses(root, {destroy});
        }
    }

    return {privateWorkers: index_control.privateWorkers, stopPrivateWorkers};
}
