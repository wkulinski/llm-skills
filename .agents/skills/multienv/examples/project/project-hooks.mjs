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
