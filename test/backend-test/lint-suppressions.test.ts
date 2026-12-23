import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dirname, "../../scripts/lint/suppressions.ts");
const BASELINE = "scripts/lint/baseline.json";
let root = "";
let repo = "";

function git(...args: Array<string>) {
    const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.hooksPath=/dev/null"];
    const result = Bun.spawnSync(["git", ...identity, ...args], { cwd: repo });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
}

function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
}

function baseline(files: Array<string>, reason = "temporary") {
    write(BASELINE, JSON.stringify({ eqeqeq: { reason, files } }));
}

function commit(message: string) {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
}

function check(cwd = repo, env: Record<string, string> = {}) {
    // CI sets both of these for the run of the gate itself.
    const inherited = { ...process.env, GITHUB_REF: undefined, TYPECHECK_MAIN_BEFORE: undefined };
    const result = Bun.spawnSync([process.execPath, script], { cwd, env: { ...inherited, ...env } });
    return { exitCode: result.exitCode, stderr: result.stderr.toString() };
}

/** A branch one commit ahead of an origin/main that already has a baseline. */
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "lint-suppressions-"));
    repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    git("init", "-q", "-b", "work");
    baseline(["a.ts", "b.ts"]);
    git("update-ref", "refs/remotes/origin/main", commit("base"));
    commit("branch");
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

/** Turns the repository into a checkout of main at its latest commit. */
function onMain() {
    git("checkout", "-q", "-B", "main");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
}

test("allows a shrinking baseline and rejects a new exemption", () => {
    baseline(["a.ts"]);
    expect(check().exitCode).toBe(0);

    baseline(["a.ts", "new.ts"]);
    const added = check();
    expect(added.exitCode).toBe(1);
    expect(added.stderr).toContain("new exemption eqeqeq in new.ts");
});

test("rejects a baseline entry with an empty reason", () => {
    baseline(["a.ts"], " ");
    const empty = check();
    expect(empty.exitCode).toBe(1);
    expect(empty.stderr).toContain("eqeqeq needs a reason");
});

test("rejects a shallow checkout that cannot show the parent commit", () => {
    baseline(["a.ts", "b.ts", "new.ts"]);
    commit("addition");
    onMain();
    const shallow = path.join(root, "shallow");
    git("clone", "-q", "--depth", "1", `file://${repo}`, shallow);
    const result = check(shallow);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("The parent of HEAD is missing");
});

test("compares a push to main with the previous tip", () => {
    const before = git("rev-parse", "HEAD");
    baseline(["a.ts", "b.ts", "new.ts"]);
    commit("addition");
    commit("unrelated");
    onMain();
    const result = check(repo, { TYPECHECK_MAIN_BEFORE: before });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("new exemption eqeqeq in new.ts");
});

test("fails when the previous tip of main is unavailable", () => {
    onMain();
    const result = check(repo, { TYPECHECK_MAIN_BEFORE: "1".repeat(40) });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("unavailable commit");
});

test("accepts the push to main that introduces the baseline", () => {
    fs.rmSync(path.join(repo, BASELINE));
    const before = commit("no baseline yet");
    baseline(["a.ts"]);
    commit("introduce the baseline");
    onMain();
    expect(check(repo, { TYPECHECK_MAIN_BEFORE: before }).exitCode).toBe(0);
});

test("accepts a disable comment that carries its own reason", () => {
    write("a.ts", "// eslint-disable-next-line eqeqeq -- the env value is a string\n");
    write("b.ts", "/*\n eslint-disable eqeqeq\n -- generated file\n */\n");
    expect(check().exitCode).toBe(0);
});

test("rejects a disable directive in a multi-line block comment", () => {
    write("a.ts", "/*\n eslint-disable typescript/no-explicit-any\n*/\nexport type Bad = any;\n");
    const result = check();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("a.ts:1:");
});

test("rejects one in a Vue script block, at its line in the file", () => {
    write(
        "A.vue",
        '<template>\n    <div></div>\n</template>\n<script setup lang="ts">\n/*\n oxlint-disable\n*/\n</script>\n'
    );
    const result = check();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("A.vue:5:");
});

test("does not take the reason from another comment", () => {
    write("a.ts", "export const a = 1; /* eslint-disable eqeqeq */ // -- unrelated\n");
    const result = check();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("a.ts:1:");
});

test("does not read a string or a template literal as a comment", () => {
    write("a.ts", 'export const a = "// eslint-disable";\nexport const b = `/* oxlint-disable */ ${a}`;\n');
    expect(check().exitCode).toBe(0);
});
