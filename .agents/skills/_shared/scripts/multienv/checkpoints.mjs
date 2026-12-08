// Dependency injection only; there is deliberately no environment/CLI failure switch.
export async function checkpointedEffect(name, effect, checkpoint, observe = async () => { return; }) {
    await observe(`${name}:before-effect`);
    const result = await effect();
    await observe(`${name}:after-effect`);
    await observe(`${name}:before-checkpoint`);
    await checkpoint(result);
    await observe(`${name}:after-checkpoint`);
    return result;
}
