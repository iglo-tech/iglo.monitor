import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
    assessBaseline,
    coverageProblems,
    formatBaseline,
    hasNoCheck,
    inheritedStaleRow,
    main,
    readBaseline,
    readCheck,
    readStrictDirectories,
    regressions,
    runCheck,
} from "../../scripts/typecheck/ratchet";

const baseline = "scripts/typecheck/baseline.txt";
const allowances = "scripts/typecheck/revert-allowances.txt";
const strictList = "scripts/typecheck/strict-directories.txt";

let latestFixture = "";
let runningCheck: Promise<unknown> = Promise.resolve();

/** A repository whose origin/main is a clean commit that the real ratchet accepts. */
function fixtureRepository() {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "iglo-ratchet-history-")));
    latestFixture = cwd;
    // A Git hook sets variables that would point Git at the outer repository.
    const localGitEnv = Bun.spawnSync(["git", "rev-parse", "--local-env-vars"]);
    expect(localGitEnv.exitCode).toBe(0);
    const localNames = localGitEnv.stdout.toString().trim().split("\n");
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !localNames.includes(name)));
    const write = (path: string, value: string) => writeFileSync(join(cwd, path), value);
    const git = (...args: Array<string>) => {
        const result = Bun.spawnSync(["git", ...args], { cwd, env });
        if (result.exitCode !== 0) {
            throw new Error(result.stderr.toString());
        }
        return result.stdout.toString().trim();
    };
    const commit = (subject: string) => {
        git("add", ".");
        git("commit", "-m", subject);
        return git("rev-parse", "HEAD");
    };
    const ciEnv = (mainBefore: string) => ({
        ...env,
        GITHUB_REF: mainBefore ? "refs/heads/main" : "",
        TYPECHECK_MAIN_BEFORE: mainBefore,
    });
    /** Runs the ratchet as `bun run typecheck:ratchet` does. Each start loads TypeScript and the Vue compiler. */
    const checkFromCommandLine = (...args: Array<string>) => {
        const script = resolve(import.meta.dir, "../../scripts/typecheck/ratchet.ts");
        const { exitCode, stderr } = Bun.spawnSync([process.execPath, script, ...args], { cwd, env: ciEnv("") });
        return { exitCode, stderr: stderr.toString() };
    };
    const checkHere = async (args: Array<"--update">, mainBefore: string) => {
        if (cwd !== latestFixture) {
            throw new Error("The test of this fixture has timed out");
        }
        const outer = { cwd: process.cwd(), env: process.env };
        const warnings = spyOn(console, "warn").mockImplementation(() => {});
        const log = spyOn(console, "log").mockImplementation(() => {});
        process.chdir(cwd);
        process.env = ciEnv(mainBefore);
        try {
            await main(args.includes("--update"));
            return { exitCode: 0, stderr: warnings.mock.calls.flat().join("\n") };
        } catch (error) {
            return { exitCode: 1, stderr: String(error) };
        } finally {
            process.env = outer.env;
            process.chdir(outer.cwd);
            warnings.mockRestore();
            log.mockRestore();
        }
    };
    /**
     * Runs the same check in this process, which has loaded both already. It changes the directory and the
     * environment of the process, and a test that timed out keeps running: so checks wait for each other,
     * and an old test cannot start another one.
     */
    const check = (args: Array<"--update"> = [], mainBefore = "") => {
        const result = runningCheck.then(() => checkHere(args, mainBefore));
        runningCheck = result.catch(() => {});
        return result;
    };

    for (const dir of ["scripts/typecheck", "node_modules/vue-tsc/bin", "src"]) {
        mkdirSync(join(cwd, dir), { recursive: true });
    }
    git("init", "-b", "main");
    expect(git("rev-parse", "--show-toplevel")).toBe(cwd);
    git("config", "user.name", "Typecheck fixture");
    git("config", "user.email", "fixture@example.test");
    write(".gitignore", "node_modules/\n");
    write("node_modules/vue-tsc/bin/vue-tsc.js", 'console.log("Total time: 0.01s");');
    const config = '{"compilerOptions":{"types":[],"lib":["es5"]},"include":["src/**/*.ts"]}';
    write("tsconfig.json", config);
    write("tsconfig-backend.json", config);
    write("src/clean.ts", "export {};\n");
    write(baseline, "");
    write(allowances, "");
    write("scripts/typecheck/allowed-src-js.txt", "");
    write(strictList, "");
    const clean = commit("Clean main");
    git("update-ref", "refs/remotes/origin/main", clean);
    return { cwd, write, git, commit, check, checkFromCommandLine, clean };
}

/** The message of a check that must fail. */
function failure({ exitCode, stderr }: { exitCode: number; stderr: string }) {
    expect(exitCode).toBe(1);
    return stderr;
}

describe("typecheck ratchet", () => {
    test("rejects a new nocheck directive, even if another is removed", () => {
        expect(hasNoCheck("// @ts-nocheck: legacy reason\nexport {};")).toBe(true);
        expect(hasNoCheck('export const text = "// @ts-nocheck";')).toBe(false);
        expect(regressions(readBaseline("a.ts\t0\tnocheck\n"), readBaseline("b.ts\t0\tnocheck\n"), [])).toEqual([
            "b.ts: remove the @ts-nocheck directive.",
        ]);
    });

    test.each([",", ".", ";", "(", "—", ":", " ", ""])("recognizes nocheck followed by %j", (suffix) => {
        expect(hasNoCheck(`// @ts-nocheck${suffix}\nexport {};`)).toBe(true);
    });

    test("recognizes directives after a shebang and in leading block comments", () => {
        expect(hasNoCheck("#!/usr/bin/env bun\n// @ts-nocheck\nexport {};")).toBe(true);
        expect(hasNoCheck("/* @ts-nocheck */\nexport {};")).toBe(true);
    });

    test("requires an exact checker exit status even after parsing diagnostics", () => {
        const error = "src/App.vue(1,1): error TS2339: Missing property.\nTotal time: 0.10s";
        expect(readCheck("vue-tsc", error, "", 2, null).diagnostics.size).toBe(1);
        expect(() => readCheck("vue-tsc", error, "", 1, null)).toThrow("vue-tsc failed");
        expect(() => readCheck("vue-tsc", error, "", null, "SIGKILL")).toThrow("SIGKILL");
        expect(() => readCheck("vue-tsc", "", "", 2, null)).toThrow("vue-tsc failed");
        const bunError = "src/main.ts(1,1): error TS2339: Missing property.";
        expect(readCheck("bun", bunError, "", 1, null).diagnostics.size).toBe(1);
        expect(() => readCheck("bun", bunError, "", 2, null)).toThrow("bun failed");
        expect(() => readCheck("bun", bunError, "", 0, null)).toThrow("bun failed");
    });

    test("rejects a truncated Vue diagnostic stream even with exit 2", () => {
        const partial = "src/App.vue(1,1): error TS2339: Missing property.\nTotal time:";
        expect(() => readCheck("vue-tsc", partial, "", 2, null)).toThrow("output is incomplete");
        expect(readCheck("vue-tsc", "Total time: 0.10s\n", "", 0, null).diagnostics.size).toBe(0);
    });

    test("keeps all diagnostics when a checker writes a large response and exits", async () => {
        const childCode = `
            const lines = Array.from({ length: 2000 }, (_, i) =>
                "src/App.vue(" + (i + 1) + ",1): error TS2339: " + "x".repeat(750) + "\\n");
            process.stdout.write(lines.join("") + "Total time: 0.10s\\n");
            process.exit(2);
        `;
        const result = await runCheck("vue-tsc", ["-e", childCode]);
        expect(result.diagnostics.size).toBe(2000);
        expect(result.diagnostics.get("src/App.vue:2000:1:TS2339")).toBe("src/App.vue");
    });

    test("rejects files that neither project checks and JavaScript outside the allowlist", () => {
        const files = [
            "sdk/zz.ts",
            "src/zz.tsx",
            "src/server/zz.mts",
            "src/server/zz.js",
            "src/allowed.js",
            "src/server/covered.ts",
        ];
        expect(coverageProblems(files, new Set(["src/server/covered.ts"]), new Set(["src/allowed.js"]))).toEqual([
            "sdk/zz.ts: include this TypeScript file in a Bun typecheck project.",
            "src/zz.tsx: include this TypeScript file in a Bun typecheck project.",
            "src/server/zz.mts: include this TypeScript file in a Bun typecheck project.",
            "src/server/zz.js: use TypeScript for new source files in src/.",
        ]);
    });

    test("validates strict directories and files against the checkout", () => {
        const listed = ["src/server", "src/server/server.ts"];
        expect(readStrictDirectories(listed.join("\n"))).toEqual(listed);
        for (const path of ["src/server/", "./src/server", "src/sevrer", "src/server/none.ts", "src/../src/server"]) {
            expect(() => readStrictDirectories(path)).toThrow("existing repository-relative file or directory");
        }
        for (const path of [
            "src/server/[id].ts",
            "src/server/#test.ts",
            "src/*",
            "src/server ",
            String.raw`src\server`,
        ]) {
            expect(() => readStrictDirectories(path)).toThrow("may use only letters, digits");
        }
    });

    test("only warns for a lower inherited row on an untouched path", () => {
        const saved = { errors: 2, nocheck: false };
        const improved = { errors: 1, nocheck: false };
        expect(inheritedStaleRow(saved, improved, saved, false)).toBe(true);
        expect(inheritedStaleRow(saved, improved, saved, true)).toBe(false);
        expect(inheritedStaleRow(saved, improved, improved, false)).toBe(false);
        expect(inheritedStaleRow(saved, { errors: 3, nocheck: false }, saved, false)).toBe(false);
    });

    test("rejects inflated snapshots even if the current errors match the old count", () => {
        const ceiling = readBaseline("a.ts\t2\n");
        const inflated = readBaseline("a.ts\t3\n");
        expect(assessBaseline(ceiling, inflated, [ceiling], [])).toEqual([
            "a.ts: fix strict type errors (3 found, 2 allowed).",
        ]);
        expect(assessBaseline(readBaseline("a.ts\t1\n"), ceiling, [ceiling], [])).toEqual([]);
    });

    test("rejects a new strict error or an increase in existing errors", () => {
        const before = readBaseline("a.ts\t1\n");
        const after = readBaseline("a.ts\t2\nb.ts\t1\n");
        expect(regressions(before, after, [])).toEqual([
            "a.ts: fix strict type errors (2 found, 1 allowed).",
            "b.ts: fix strict type errors (1 found, 0 allowed).",
        ]);
    });

    test("allows fixes and writes a sorted, lower baseline", () => {
        const before = readBaseline("a.ts\t2\nb.ts\t1\nc.ts\t1\n");
        const after = readBaseline("c.ts\t1\na.ts\t1\n");
        expect(regressions(before, after, [])).toEqual([]);
        expect(formatBaseline(after)).toBe("a.ts\t1\nc.ts\t1\n");
    });

    test("rejects trading an error in one file for an error in another", () => {
        expect(regressions(readBaseline("a.ts\t1\n"), readBaseline("b.ts\t1\n"), [])).toEqual([
            "b.ts: fix strict type errors (1 found, 0 allowed).",
        ]);
    });

    test("allows a file removing nocheck to record the errors it exposes once", () => {
        const before = readBaseline("a.ts\t0\tnocheck\n");
        const uncovered = readBaseline("a.ts\t3\n");
        expect(regressions(before, uncovered, [])).toEqual([]);
        expect(formatBaseline(uncovered)).toBe("a.ts\t3\n");
        expect(regressions(uncovered, readBaseline("a.ts\t4\n"), [])).toHaveLength(1);
    });

    test("requires zero debt in strict directories and their descendants", () => {
        const debt = readBaseline("src/foo/a.ts\t0\tnocheck\nsrc/foo/sub/b.ts\t1\nsrc/foobar/c.ts\t2\n");
        expect(regressions(debt, debt, ["src/foo"])).toEqual([
            "src/foo/a.ts: remove the @ts-nocheck directive.",
            "src/foo/sub/b.ts: fix strict type errors (1 found, 0 allowed).",
        ]);
    });

    test("reports the result on the command line", () => {
        const { cwd, write, checkFromCommandLine } = fixtureRepository();
        try {
            expect(checkFromCommandLine()).toEqual({ exitCode: 0, stderr: "" });
            write("src/clean.ts", "// @ts-nocheck\nexport {};\n");
            expect(checkFromCommandLine()).toEqual({
                exitCode: 1,
                stderr: "typecheck ratchet: src/clean.ts: remove the @ts-nocheck directive.\n",
            });
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    }, 30_000);

    test("regenerates the baseline on the command line", async () => {
        const { cwd, write, git, commit, checkFromCommandLine } = fixtureRepository();
        try {
            for (const file of ["src/clean.ts", "src/legacy.ts"]) {
                write(file, "// @ts-nocheck\nexport {};\n");
            }
            write(baseline, "src/clean.ts\t0\tnocheck\nsrc/legacy.ts\t0\tnocheck\n");
            git("update-ref", "refs/remotes/origin/main", commit("Legacy code"));
            git("switch", "-c", "fix");
            write("src/clean.ts", "export {};\n");
            expect(checkFromCommandLine("--update")).toEqual({ exitCode: 0, stderr: "" });
            expect(await Bun.file(join(cwd, baseline)).text()).toBe("src/legacy.ts\t0\tnocheck\n");
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    }, 30_000);

    test("rejects a source file that no project checks or that is not TypeScript", async () => {
        const { cwd, write, check } = fixtureRepository();
        try {
            write("outside.ts", "export {};\n");
            write("src/script.js", "export {};\n");
            expect(await check()).toEqual({
                exitCode: 1,
                stderr: [
                    "Error: outside.ts: include this TypeScript file in a Bun typecheck project.",
                    "src/script.js: use TypeScript for new source files in src/.",
                ].join("\n"),
            });
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    }, 30_000);

    test("requires a refreshed baseline, and only warns on main or for a row that the branch inherited", async () => {
        const { cwd, write, git, commit, check } = fixtureRepository();
        const legacy = "// @ts-nocheck\nexport {};\n";
        const legacyRow = "src/legacy.ts\t0\tnocheck\n";
        const otherRow = "src/other.ts\t0\tnocheck\n";
        const refresh = `Refresh ${baseline} with 'bun run typecheck:ratchet --update' and commit it. Changed files:\n`;
        try {
            write("src/legacy.ts", legacy);
            write("src/other.ts", legacy);
            write(baseline, legacyRow + otherRow);
            git("update-ref", "refs/remotes/origin/main", commit("Legacy code"));

            git("switch", "-c", "fix");
            write("src/legacy.ts", "export {};\n");
            const fix = commit("Fix without a refresh");
            expect(await check()).toEqual({ exitCode: 1, stderr: `Error: ${refresh}src/legacy.ts` });

            git("switch", "-C", "main");
            const warning = { exitCode: 0, stderr: `typecheck ratchet: ${refresh}src/legacy.ts` };
            expect(await check()).toEqual(warning);

            git("update-ref", "refs/remotes/origin/main", fix);
            git("switch", "-c", "unrelated");
            write("src/clean.ts", "export const unrelated = 1;\n");
            commit("Leave the stale row alone");
            expect(await check()).toEqual(warning);

            write("src/other.ts", "export {};\n");
            commit("Fix another file without a refresh");
            expect(await check()).toEqual({ exitCode: 1, stderr: `Error: ${refresh}src/legacy.ts\nsrc/other.ts` });
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    }, 30_000);

    test("requires sorted baseline rows", async () => {
        const { cwd, write, git, commit, check } = fixtureRepository();
        const rows = ["src/a.ts\t0\tnocheck\n", "src/b.ts\t0\tnocheck\n"];
        try {
            write("src/a.ts", "// @ts-nocheck\nexport {};\n");
            write("src/b.ts", "// @ts-nocheck\nexport {};\n");
            write(baseline, rows.join(""));
            git("update-ref", "refs/remotes/origin/main", commit("Legacy code"));
            git("switch", "-c", "unsorted");
            write(baseline, rows.reverse().join(""));
            commit("Write the rows in another order");
            expect(await check()).toEqual({
                exitCode: 1,
                stderr: `Error: Refresh ${baseline} with 'bun run typecheck:ratchet --update' and commit it. Changed files:\n`,
            });
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    }, 30_000);

    test("drops a strict list entry only for a deletion or a validated restoration", async () => {
        const { cwd, write, git, commit, check } = fixtureRepository();
        const legacy = "// @ts-nocheck\nexport const legacy: number = 1;\n";
        const branch = (name: string, from: string) => git("switch", "-c", name, from);

        try {
            mkdirSync(join(cwd, "src/done"));
            write("src/done/a.ts", legacy);
            write("src/done/b.ts", "export const second: string = 'b';\n");
            write(baseline, "src/done/a.ts\t0\tnocheck\n");
            commit("Legacy code");
            write("src/done/a.ts", "export const typed: number = 1;\n");
            write(baseline, "");
            write(strictList, "src/done\n");
            const rewrite = commit("Rewrite and lock");
            git("update-ref", "refs/remotes/origin/main", rewrite);

            branch("removal", rewrite);
            write(strictList, "");
            commit("Drop the entry");
            expect(failure(await check())).toContain("keep 'src/done'");

            write(allowances, `${"0".repeat(40)}\tsrc/done/b.ts\n`);
            const forged = commit("Name a commit that does not exist");
            expect(failure(await check())).toContain("keep 'src/done'");
            git("update-ref", "refs/remotes/origin/main", forged);
            expect(failure(await check(["--update"], rewrite))).toContain("keep 'src/done'");
            git("update-ref", "refs/remotes/origin/main", rewrite);

            branch("restoration", rewrite);
            git("revert", "--no-edit", rewrite);
            write(allowances, `${rewrite}\tsrc/done/a.ts\n`);
            commit("Allow the restored debt");
            expect(await check()).toEqual({ exitCode: 0, stderr: "" });

            branch("rename", rewrite);
            mkdirSync(join(cwd, "src/moved"));
            git("mv", "src/done/a.ts", "src/moved/a.ts");
            git("mv", "src/done/b.ts", "src/moved/b.ts");
            write(strictList, "src/moved/a.ts\n");
            commit("Move the directory, list one file");
            expect(failure(await check())).toContain("list 'src/moved/b.ts', renamed from the strict 'src/done/b.ts'");
            write(strictList, "src/moved\n");
            commit("List the new directory");
            expect((await check()).exitCode).toBe(0);

            branch("move-out", rewrite);
            git("mv", "src/done/b.ts", "src/done/c.ts");
            commit("Rename inside the listed directory");
            expect((await check()).exitCode).toBe(0);
            git("mv", "src/done/c.ts", "src/b.ts");
            commit("Move a file out of the listed directory");
            expect(failure(await check())).toContain("list 'src/b.ts', renamed from the strict 'src/done/b.ts'");

            branch("files", rewrite);
            write(strictList, "src/done\nsrc/clean.ts\n");
            const locked = commit("Lock a file");
            git("update-ref", "refs/remotes/origin/main", locked);
            write("src/clean.ts", "// @ts-nocheck\nexport {};\n");
            write(baseline, "src/clean.ts\t0\tnocheck\n");
            expect(failure(await check(["--update"]))).toContain("src/clean.ts: remove the @ts-nocheck");
            git("restore", ".");
            write(strictList, "src/done\n");
            expect(failure(await check())).toContain("keep 'src/clean.ts'");
            git("mv", "src/clean.ts", "src/renamed.ts");
            expect(failure(await check())).toContain("list 'src/renamed.ts'");
            write(strictList, "src/done\nsrc/renamed.ts\n");
            expect((await check()).exitCode).toBe(0);
            git("rm", "-f", "src/renamed.ts");
            write(strictList, "src/done\n");
            expect((await check()).exitCode).toBe(0);
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    }, 30_000);

    test("revert allowances cannot mint debt before a branch or CI ceiling", async () => {
        const file = "src/legacy.ts";
        const row = `${file}\t0\tnocheck\n`;
        const { cwd, write, git, commit, check, clean } = fixtureRepository();

        try {
            git("switch", "-c", "forged-revert");
            write(file, "// @ts-nocheck\nexport {};\n");
            write(baseline, row);
            commit("Invent debt");
            rmSync(join(cwd, file));
            write(baseline, "");
            const deletion = commit("Delete invented debt");
            git("revert", "--no-edit", deletion);
            write(allowances, `${deletion}\t${file}\n`);
            const forged = commit("Claim revert allowance");
            const branch = await check();
            expect(branch.exitCode).toBe(1);
            expect(branch.stderr).toContain(`${file}: remove the @ts-nocheck`);
            git("switch", "--detach", forged);
            git("update-ref", "refs/remotes/origin/main", forged);
            const ci = await check(["--update"], clean);
            expect(ci.exitCode).toBe(1);
            expect(ci.stderr).toContain(`${file}: remove the @ts-nocheck`);
            expect(git("status", "--porcelain")).toBe("");

            git("update-ref", "refs/remotes/origin/main", clean);
            git("switch", "main");
            write(file, "// @ts-nocheck\nexport {};\n");
            write(baseline, row);
            commit("Historical debt already on main");
            write(file, "export {};\n");
            write(baseline, "");
            const fix = commit("Lower historical debt on main");
            git("update-ref", "refs/remotes/origin/main", fix);
            git("switch", "-c", "legitimate-revert");
            git("revert", "--no-edit", fix);
            write(allowances, `${fix}\t${file}\n`);
            commit("Record exact revert allowance");
            expect((await check()).exitCode).toBe(0);
            git("switch", "main");
            git("merge", "--no-ff", "--no-edit", "legitimate-revert");
            git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
            expect((await check([], fix)).exitCode).toBe(0);

            // A commit inside a merged branch adds and removes debt that main never carried.
            git("switch", "-c", "add-and-delete");
            write("src/inner.ts", "// @ts-nocheck\nexport {};\n");
            write(baseline, `src/inner.ts\t0\tnocheck\n${row}`);
            commit("Add debt inside a branch");
            rmSync(join(cwd, "src/inner.ts"));
            write(baseline, row);
            const inner = commit("Delete it inside the branch");
            git("switch", "main");
            git("merge", "--no-ff", "--no-edit", "add-and-delete");
            git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
            git("switch", "-c", "revert-inner");
            git("revert", "--no-edit", inner);
            write(allowances, `${fix}\t${file}\n${inner}\tsrc/inner.ts\n`);
            write(baseline, git("show", `${inner}^1:${baseline}`) + "\n");
            commit("Claim debt from inside a merged branch");
            const sidestepped = await check();
            expect(sidestepped.exitCode).toBe(1);
            expect(sidestepped.stderr).toContain("first-parent history of origin/main");

            git("switch", "-c", "merge-main", fix);
            write(file, "export const retained: number = 1;\n");
            commit("Keep the typed version on the topic branch");
            git("merge", "--no-commit", "--no-ff", "-s", "ours", "main");
            write(allowances, `${fix}\t${file}\n`);
            commit("Merge main while retaining the typed version");
            expect((await check()).exitCode).toBe(0);
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    }, 30_000);

    test("a revert allowance requires the exact old file and a commit in the history of HEAD", async () => {
        const file = "src/legacy.ts";
        const { cwd, write, git, commit, check } = fixtureRepository();
        try {
            write(file, "// @ts-nocheck\nexport {};\n");
            write(baseline, `${file}\t0\tnocheck\n`);
            const legacy = commit("Legacy code");
            write(file, "export {};\n");
            write(baseline, "");
            const fix = commit("Remove the debt");
            git("update-ref", "refs/remotes/origin/main", fix);
            const refusal = `Error: ${file}: revert allowance requires the exact file and debt from before ${fix}, which must have lowered its debt.`;

            git("switch", "-c", "changed-file");
            git("revert", "--no-edit", fix);
            write(allowances, `${fix}\t${file}\n`);
            commit("Allow the restored debt");
            expect(await check()).toEqual({ exitCode: 0, stderr: "" });
            write(file, "// @ts-nocheck\nexport const different = 1;\n");
            commit("Change the restored file");
            expect(await check()).toEqual({ exitCode: 1, stderr: refusal });

            // Main was reset to before the fix, so HEAD has the old file but not the commit that it names.
            git("switch", "-C", "main", legacy);
            write(allowances, `${fix}\t${file}\n`);
            commit("Name a commit that main no longer has");
            expect(await check([], fix)).toEqual({ exitCode: 1, stderr: refusal });
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    }, 30_000);
});
