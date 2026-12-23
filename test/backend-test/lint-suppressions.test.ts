import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { suppressionErrors } from "../../scripts/lint/suppressions";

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

/** CI sets both variables for the run of the gate itself. */
function environment(env: Record<string, string>) {
    return { ...process.env, GITHUB_REF: undefined, TYPECHECK_MAIN_BEFORE: undefined, ...env };
}

/** The problems that the check finds. This process has loaded TypeScript and the Vue compiler already. */
async function check(directory = repo, env: Record<string, string> = {}) {
    return (await suppressionErrors(directory, environment(env))).join("\n");
}

/** Runs the check as `bun run lint` does. Each start loads TypeScript and the Vue compiler. */
function checkFromCommandLine(env: Record<string, string> = {}) {
    const result = Bun.spawnSync([process.execPath, script], { cwd: repo, env: environment(env) });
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

test("passes on the command line", () => {
    expect(checkFromCommandLine()).toEqual({ exitCode: 0, stderr: "" });
}, 30_000);

test("fails on the command line, with the previous tip of main from the environment", () => {
    onMain();
    expect(checkFromCommandLine({ TYPECHECK_MAIN_BEFORE: "1".repeat(40) })).toEqual({
        exitCode: 1,
        stderr: `TYPECHECK_MAIN_BEFORE names an unavailable commit (${"1".repeat(40)}). Fetch the previous main tip.\n`,
    });
}, 30_000);

test("fails on the command line for a single source violation", () => {
    write("a.ts", "// eslint-disable-next-line eqeqeq\n");
    expect(checkFromCommandLine()).toEqual({
        exitCode: 1,
        stderr: 'a.ts:1: give the lint suppression a reason after " -- ".\n',
    });
}, 30_000);

test("allows a shrinking baseline", async () => {
    baseline(["a.ts"]);
    expect(await check()).toBe("");
});

test("rejects a new exemption", async () => {
    baseline(["a.ts", "new.ts"]);
    expect(await check()).toContain("new exemption eqeqeq in new.ts");
});

test("rejects a baseline entry with an empty reason", async () => {
    baseline(["a.ts"], " ");
    expect(await check()).toContain("eqeqeq needs a reason");
});

test("rejects a shallow checkout that cannot show the parent commit", async () => {
    baseline(["a.ts", "b.ts", "new.ts"]);
    commit("addition");
    onMain();
    const shallow = path.join(root, "shallow");
    git("clone", "-q", "--depth", "1", `file://${repo}`, shallow);
    expect(await check(shallow)).toContain("The parent of HEAD is missing");
});

test("compares a push to main with the previous tip", async () => {
    const before = git("rev-parse", "HEAD");
    baseline(["a.ts", "b.ts", "new.ts"]);
    commit("addition");
    commit("unrelated");
    onMain();
    expect(await check(repo, { TYPECHECK_MAIN_BEFORE: before })).toContain("new exemption eqeqeq in new.ts");
});

test("fails when the previous tip of main is unavailable", async () => {
    onMain();
    expect(await check(repo, { TYPECHECK_MAIN_BEFORE: "1".repeat(40) })).toContain("unavailable commit");
});

test("accepts the push to main that introduces the baseline", async () => {
    fs.rmSync(path.join(repo, BASELINE));
    const before = commit("no baseline yet");
    baseline(["a.ts"]);
    commit("introduce the baseline");
    onMain();
    expect(await check(repo, { TYPECHECK_MAIN_BEFORE: before })).toBe("");
});

test("accepts a disable comment that carries its own reason", async () => {
    write("a.ts", "// eslint-disable-next-line eqeqeq -- the env value is a string\n");
    write("b.ts", "/*\n eslint-disable eqeqeq\n -- generated file\n */\n");
    expect(await check()).toBe("");
});

test("rejects a disable directive in a multi-line block comment", async () => {
    write("a.ts", "/*\n eslint-disable typescript/no-explicit-any\n*/\nexport type Bad = any;\n");
    expect(await check()).toContain("a.ts:1:");
});

test("rejects one in a Vue script block, at its line in the file", async () => {
    write(
        "A.vue",
        '<template>\n    <div></div>\n</template>\n<script setup lang="ts">\n/*\n oxlint-disable\n*/\n</script>\n'
    );
    expect(await check()).toContain("A.vue:5:");
});

test("does not take the reason from another comment", async () => {
    write("a.ts", "export const a = 1; /* eslint-disable eqeqeq */ // -- unrelated\n");
    expect(await check()).toContain("a.ts:1:");
});

test("does not read a string or a template literal as a comment", async () => {
    write("a.ts", 'export const a = "// eslint-disable";\nexport const b = `/* oxlint-disable */ ${a}`;\n');
    expect(await check()).toBe("");
});
