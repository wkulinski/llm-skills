import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, readFileSync, statSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {it} from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Skills invoke scripts directly (`<skill_dir>/scripts/<name>.mjs`) and consumers
// treat a missing executable bit as a hard error, so every tracked script with a
// shebang must be committed as executable. lsm sync copies the mode as-is.
it("commits every tracked script with a shebang as executable", () => {
    const entries = execFileSync("git", ["ls-files", "-s", "--", ".agents/skills", "distribution"], {
        cwd: ROOT,
        encoding: "utf8",
    }).split("\n").filter(Boolean);

    const missing = entries
        .map(line => line.match(/^(\d+) \S+ \d+\t(.+)$/))
        .filter(match => match && /\.(?:mjs|cjs|js|sh)$/.test(match[2]))
        .filter(match => existsSync(path.join(ROOT, match[2])))
        .filter(match => readFileSync(path.join(ROOT, match[2]), "utf8").startsWith("#!"))
        .filter(match => match[1] !== "100755")
        .map(match => match[2]);

    assert.deepEqual(missing, []);
});

// Include newly authored, unstaged skills: their source modes are the modes a
// selective installer receives before the files enter Git's index.
it("keeps every available skill script with a shebang executable on disk", () => {
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ".agents/skills", "distribution"], {
        cwd: ROOT, encoding: "utf8",
    }).split("\0").filter(Boolean);
    const missing = [...new Set(files)]
        .filter(file => /\.(?:mjs|cjs|js|sh)$/.test(file) && existsSync(path.join(ROOT, file)))
        .filter(file => readFileSync(path.join(ROOT, file), "utf8").startsWith("#!"))
        .filter(file => !(statSync(path.join(ROOT, file)).mode & 0o111));
    assert.deepEqual(missing, []);
});
