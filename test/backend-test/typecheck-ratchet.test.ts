import { describe, expect, test } from "bun:test";
import { formatBaseline, hasNoCheck, readBaseline, regressions } from "../../scripts/typecheck/ratchet";

describe("typecheck ratchet", () => {
    test("rejects a new nocheck directive, even if another is removed", () => {
        expect(hasNoCheck("// @ts-nocheck: legacy reason\nexport {};")).toBe(true);
        expect(hasNoCheck('export const text = "// @ts-nocheck";')).toBe(false);
        expect(regressions(readBaseline("a.ts\t0\tnocheck\n"), readBaseline("b.ts\t0\tnocheck\n"), [])).toEqual([
            "b.ts: remove the @ts-nocheck directive.",
        ]);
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
