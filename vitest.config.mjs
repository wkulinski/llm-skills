import {defineConfig} from "vitest/config";

// Opt in files that isolate their Git repositories and simulate Docker.
const parallelUnits = [
    "commands", "database-recovery", "destroy", "evidence", "findings", "templates",
].map(name => `tests/skills/multienv/${name}.test.mjs`);

export default defineConfig({
    test: {
        projects: [
            {
                test: {
                    name: "unit",
                    include: ["tests/**/*.test.mjs"],
                    exclude: ["tests/**/*.integration.test.mjs", ...parallelUnits],
                    // Hybrid lifecycle tests fingerprint the repository between prepare and claim.
                    fileParallelism: false,
                },
            },
            {
                test: {
                    name: "unit-multienv",
                    include: parallelUnits,
                    maxWorkers: 3,
                    sequence: {groupOrder: 1},
                },
            },
            {
                test: {
                    name: "integration",
                    include: ["tests/**/*.integration.test.mjs"],
                    testTimeout: 30_000,
                },
            },
        ],
    },
});
