import {spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, it} from "vitest";
import {writeSharedSettings} from "../../helpers/shared-settings.mjs";

const loader = path.resolve(import.meta.dirname, "../../../.agents/skills/_shared/scripts/env-load.sh");
const php = "php-symfony-postgres";
const enabled = {cqrsMonolith: true};
let cwd;

beforeEach(() => {
    cwd = mkdtempSync(path.join(os.tmpdir(), "skills-profile-"));
    writeFileSync(path.join(cwd, ".env.local"), "SKILLS_STACK_PROFILE=invalid\nCQRS_MONOLITH_STANDARD_OVERRIDES=1\n");
    writeFileSync(path.join(cwd, ".env.test"), "SKILLS_STACK_PROFILE=generic\n");
});
afterEach(() => rmSync(cwd, {recursive: true, force: true}));

function run(environment = "dev") {
    return spawnSync("bash", ["-c", `set -euo pipefail
source "$1"
ensure_repo_env_loaded "$PWD"
profile="$(resolve_stack_profile "$PWD")" || exit $?
printf '%s\\n' "$profile"
: > after-preflight`, "profile-test", loader], {
        cwd, encoding: "utf8", env: {...process.env, APP_ENV: environment, SKILLS_STACK_PROFILE: "invalid"},
    });
}

it.each(["dev", "test"])("uses the same JSON layers despite old %s settings", environment => {
    expect(run(environment).stdout).toBe("generic\n");
    writeSharedSettings(cwd, {project: {stackProfile: "generic"}});
    const file = writeSharedSettings(cwd, {project: {stackProfile: php, standards: enabled}}, true);
    expect(run(environment)).toMatchObject({status: 0, stdout: php + "\n", stderr: ""});
    rmSync(file);
    expect(run(environment).stdout).toBe("generic\n");
});

it.each([
    [{stackProfile: "unknown"}, {}, "INVALID_STACK_PROFILE"],
    [{}, {stackProfile: "PHP-SYMFONY-POSTGRES"}, "INVALID_STACK_PROFILE"],
    [{standards: enabled}, {}, "CQRS_OVERRIDE_REQUIRES_PHP_PROFILE"],
    [{stackProfile: "generic"}, {standards: enabled}, "CQRS_OVERRIDE_REQUIRES_PHP_PROFILE"],
    [{stackProfile: php, standards: enabled}, {stackProfile: "generic"}, "CQRS_OVERRIDE_REQUIRES_PHP_PROFILE"],
    [{stackProfile: php}, {standards: {cqrsMonolith: "1"}}, "INVALID_VALUE"],
])("stops before writes for invalid settings %#", (project, local, code) => {
    writeSharedSettings(cwd, {project});
    writeSharedSettings(cwd, {project: local}, true);
    const result = run();
    expect(result).toMatchObject({status: 2, stdout: ""});
    expect(result.stderr).toContain(code);
    expect(existsSync(path.join(cwd, "after-preflight"))).toBe(false);
});

it("checks CQRS only after resolving both fields", () => {
    writeSharedSettings(cwd, {project: {standards: enabled}});
    writeSharedSettings(cwd, {project: {stackProfile: php}}, true);
    expect(run().stdout).toBe(php + "\n");
    writeSharedSettings(cwd, {project: {standards: {cqrsMonolith: false}}}, true);
    expect(run().stdout).toBe("generic\n");
});
