import { describe, expect, test } from "bun:test";
import {
    assessBaseline,
    coverageProblems,
    formatBaseline,
    hasNoCheck,
    inheritedStaleRow,
    readBaseline,
    readCheck,
    readStrictDirectories,
    regressions,
    runCheck,
} from "../../scripts/typecheck/ratchet";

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
        const error = "src/App.vue(1,1): error TS2339: Missing property.";
        expect(readCheck("vue-tsc", error, "", 2, null).diagnostics.size).toBe(1);
        expect(() => readCheck("vue-tsc", error, "", 1, null)).toThrow("vue-tsc failed");
        expect(() => readCheck("vue-tsc", error, "", null, "SIGKILL")).toThrow("SIGKILL");
        expect(() => readCheck("vue-tsc", "", "", 2, null)).toThrow("vue-tsc failed");
        const bunError = "src/main.ts(1,1): error TS2339: Missing property.";
        expect(readCheck("bun", bunError, "", 1, null).diagnostics.size).toBe(1);
        expect(() => readCheck("bun", bunError, "", 2, null)).toThrow("bun failed");
        expect(() => readCheck("bun", bunError, "", 0, null)).toThrow("bun failed");
    });

    test("keeps all diagnostics when a checker writes a large response and exits", async () => {
        const childCode = `
            const lines = Array.from({ length: 2000 }, (_, i) =>
                "src/App.vue(" + (i + 1) + ",1): error TS2339: " + "x".repeat(750) + "\\n");
            process.stdout.write(lines.join(""));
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

    test("validates strict directories against the checkout", async () => {
        expect(await readStrictDirectories("src/server\n")).toEqual(["src/server"]);
        for (const path of ["src/server/", "./src/server", "src/sevrer", "tsconfig.json", "src/../src/server"]) {
            await expect(readStrictDirectories(path)).rejects.toThrow("existing repository-relative directory");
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
});
