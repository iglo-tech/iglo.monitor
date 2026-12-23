import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dirname, "../../scripts/lint/suppressions.ts");
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "lint-suppressions-"));

function git(...args: Array<string>) {
    const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.hooksPath=/dev/null"];
    const result = Bun.spawnSync(["git", ...identity, ...args], { cwd: repo });
    expect(result.exitCode).toBe(0);
}

function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
}

function baseline(...files: Array<string>) {
    write("scripts/lint/baseline.json", JSON.stringify({ eqeqeq: { reason: "temporary", files } }));
}

function check() {
    const result = Bun.spawnSync([process.execPath, script], { cwd: repo });
    return { exitCode: result.exitCode, stderr: result.stderr.toString() };
}

beforeAll(() => {
    git("init", "-q", "-b", "work");
    baseline("a.ts", "b.ts");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "branch");
});

afterAll(() => {
    fs.rmSync(repo, { recursive: true, force: true });
});

test("allows a shrinking baseline and rejects a new exemption", () => {
    baseline("a.ts");
    expect(check().exitCode).toBe(0);

    baseline("a.ts", "new.ts");
    const added = check();
    expect(added.exitCode).toBe(1);
    expect(added.stderr).toContain("new exemption eqeqeq in new.ts");
    baseline("a.ts", "b.ts");
});

test("rejects an inline disable without a reason", () => {
    // Joined so that the check does not read this file's fixtures as suppressions.
    const directive = ["//", "oxlint-disable-next-line eqeqeq"].join(" ");
    write("a.ts", `${directive} -- the env value is a string\n`);
    expect(check().exitCode).toBe(0);

    write("a.ts", `${directive}\n`);
    const bare = check();
    expect(bare.exitCode).toBe(1);
    expect(bare.stderr).toContain("a.ts:1:");
    fs.rmSync(path.join(repo, "a.ts"));
});
