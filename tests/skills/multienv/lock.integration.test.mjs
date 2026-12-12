import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {afterEach, expect, it, vi} from "vitest";
import {withLock, withLockSlot} from "../../../.agents/skills/_shared/scripts/multienv/lock.mjs";

const roots = [];
const filename = () => { const root = mkdtempSync(path.join(tmpdir(), "env-try-lock-")); roots.push(root); return path.join(root, "lease"); };
afterEach(() => { for (const root of roots.splice(0)) { rmSync(root, {recursive: true, force: true}); } });

it("returns a real nonblocking conflict without entering the callback, then acquires after release", async () => {
    const lock = filename(), entered = vi.fn();
    await withLock(lock, "exclusive", async () => {
        expect(await withLock(lock, "shared", entered, {nonblocking: true})).toEqual({acquired: false});
        expect(entered).not.toHaveBeenCalled();
    });
    expect(await withLock(lock, "shared", () => 42, {nonblocking: true})).toEqual({acquired: true, value: 42});
});

it("reports OS errors rather than a retryable conflict", async () => {
    const lock = filename();
    await expect(withLock(path.join(lock, "absent", "lease"), "shared", () => null, {nonblocking: true})).rejects.toThrow("Lock acquisition failed");
});

it("reports loss of the holder after a successful try-lock", async () => {
    const lock = filename();
    await expect(withLock(lock, "shared", async () => {
        const children = readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
        const holder = children.find(pid => {
            try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(lock); } catch { return false; }
        });
        expect(holder).toBeDefined();
        process.kill(-Number(holder), "SIGKILL");
        await sleep(30);
    }, {nonblocking: true})).rejects.toThrow("Lock ownership lost");
});

it("allows exactly two slot owners, admits a waiter when either is free, and releases on failure", async () => {
    const first = filename(), slots = [first, `${first}-second`], entered = [], active = new Set(), observed = [];
    let releaseFirst, releaseSecond;
    const gates = [new Promise(resolve => { releaseFirst = resolve; }), new Promise(resolve => { releaseSecond = resolve; }), Promise.resolve()];
    const owner = index => withLockSlot(slots, async () => {
        entered.push(index); active.add(index); observed.push(active.size);
        try { await gates[index]; return index; } finally { active.delete(index); }
    });
    const owners = [owner(0), owner(1)];
    try {
        const deadline = Date.now() + 5000;
        while (entered.length < 2 && Date.now() < deadline) { await sleep(10); }
        expect(entered).toHaveLength(2);
        owners.push(owner(2)); await sleep(100);
        expect(entered).toHaveLength(2);
        releaseSecond(); expect(await owners[1]).toBe(1); expect(await owners[2]).toBe(2);
        expect(active.has(0)).toBe(true); expect(Math.max(...observed)).toBe(2);
    } finally { releaseFirst(); releaseSecond(); await Promise.allSettled(owners); }
    await expect(withLockSlot(slots, () => { throw new Error("section failed"); })).rejects.toThrow("section failed");
    expect(await withLockSlot(slots, () => "reused")).toBe("reused");
});

it.each(["capture", "inherit"])("retains the lease until a protected %s child has closed after its callback returns", async stdio => {
    const {exec} = await import("../../../.agents/skills/_shared/scripts/multienv/exec.mjs");
    const {existsSync} = await import("node:fs");
    const lock = filename(), marker = `${lock}.closed`;
    let entered, task;
    const started = new Promise(resolve => { entered = resolve; });
    const owner = withLock(lock, "exclusive", () => {
        task = exec(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'done'), 120)", marker], {stdio});
        entered();
    });
    await started;
    const waiter = withLock(lock, "exclusive", () => expect(existsSync(marker)).toBe(true));
    await Promise.all([owner, waiter]);
    expect((await task).code).toBe(0);
});
