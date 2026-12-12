import {readFile} from "node:fs/promises";
import path from "node:path";

async function applySql({worktree, compose}, file) {
    const input = await readFile(path.join(worktree, file), "utf8");
    await compose(["exec", "-T", "database", "psql", "-U", "example", "-d", "example", "-v", "ON_ERROR_STOP=1"], {input});
}

export async function migrate(context) {
    await applySql(context, "migrations/001-example-message.sql");
}

export async function seed(context) {
    await migrate(context);
    await applySql(context, "seeds/example-message.sql");
}

// The v2 example uses the same SQL operations and stores their ordering here.
export const lifecycle = {
    ensureImage: ["pull"],
    devDependencies: [{id: "cold-dev", run: seed, when: "cold"}, "devDependency"],
    testDependencies: [{id: "cold-test", run: seed, when: "cold"}, "testDependency"],
    migrateDatabase: [migrate],
    templateSeed: [seed],
};

export function environmentFiles(values) {
    return {
        "var/agent/example-dev.env": {EXAMPLE_HTTP_PORT: values["port.http"]},
        "var/agent/example-test.env": {EXAMPLE_TEST_PORT: values["port.testDb"]},
    };
}
