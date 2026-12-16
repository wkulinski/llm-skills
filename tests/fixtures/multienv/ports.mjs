import {randomInt} from "node:crypto";
import {createServer} from "node:net";

export function unusedIssuePortBase({issueStep, offsets}, issues) {
    const values = Object.values(offsets).filter(Number.isInteger);
    return unusedPortBase(issues.flatMap(issue => values.map(offset => issue * issueStep + offset)));
}

export async function unusedPortBase(offsets) {
    for (let attempt = 0; attempt < 20; attempt++) {
        const base = randomInt(41000, 53000);
        const servers = offsets.map(() => createServer());
        const bound = await Promise.all(servers.map((server, index) => new Promise(resolve => {
            server.once("error", () => resolve(false));
            server.listen(base + offsets[index], "127.0.0.1", () => resolve(true));
        })));
        await Promise.all(servers.filter(server => server.listening).map(server => new Promise(resolve => server.close(resolve))));
        if (bound.every(Boolean)) { return base; }
    }
    throw new Error("Cannot find free loopback ports for the fixture.");
}
