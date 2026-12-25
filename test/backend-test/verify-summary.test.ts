import { expect, onTestFinished, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "../..");

/** Runs the gate with a script in place of Bun. The gate gets its output read by `reader`. */
function runGate(bunStub: string, reader = "cat", shards = 1) {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "verify-summary-")));
    onTestFinished(() => fs.rmSync(repo, { recursive: true, force: true }));
    const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));
    const env = {
        ...Object.fromEntries(inherited),
        BUN_BIN: path.join(repo, "bun"),
        IGLO_E2E_SHARDS: String(shards),
        REAL_BUN: process.execPath,
    };
    for (const file of ["scripts/verify", ".githooks/lib.sh"]) {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.copyFileSync(path.join(projectRoot, file), path.join(repo, file));
    }
    fs.writeFileSync(env.BUN_BIN, `#!/bin/sh\n${bunStub}`, { mode: 0o755 });
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo, env }).exitCode).toBe(0);
    const command = `{ sh scripts/verify; echo "$?" > exit-code; } | { ${reader}; }`;
    const { stdout, stderr } = Bun.spawnSync(["sh", "-c", command], { cwd: repo, env });
    const exitCode = Number(fs.readFileSync(path.join(repo, "exit-code"), "utf8"));
    return { repo, exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

/** What follows the last empty line. */
const lastLines = (output: string) => output.trimEnd().split("\n\n").at(-1)?.split("\n");

test("a passing gate says where the trace of a flaky browser test is", () => {
    const { repo, exitCode, stdout, stderr } = runGate(`
if [ "$1 $2" = "x playwright" ]; then
    mkdir -p "$IGLO_E2E_OUTPUT_DIR/playwright-test-results/flaky"
    touch "$IGLO_E2E_OUTPUT_DIR/playwright-test-results/flaky/trace.zip"
    echo "  1 flaky"
fi
`);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    const trace = path.join(repo, "private/e2e-shard-1/playwright-test-results/flaky/trace.zip");
    expect(stdout).toContain(`\nverify: trace of a failed attempt: ${trace}\n`);
}, 30_000);

/** Takes the place of Playwright, with seven tests. A shard runs those of its list, or all but those. */
const splitStub = `
all=$(for i in 1 2 3 4 5 6 7; do echo "  [specs] › a.spec.ts:$i:5 › Form › test $i"; done)
case "$*" in
    "x playwright "*" --list "*) echo "Listing tests:"; echo "$all"; echo "Total: 7 tests in 1 file"; exit "\${LIST_EXIT:-0}" ;;
    "x playwright "*" --test-list "*) option=-xF ;;
    "x playwright "*" --test-list-invert "*) option=-vxF ;;
    *) exit 0 ;;
esac
while [ "$1" != --test-list ] && [ "$1" != --test-list-invert ]; do shift; done
echo "$all" | sed "s/^ *//" | grep "$option" -f "$2" | sed "s/^/    /"
`;

test.each([
    [1, [["1", "2", "3", "4", "5", "6", "7"]]],
    [
        3,
        [
            ["1", "4", "7"],
            ["2", "5"],
            ["3", "6"],
        ],
    ],
])(
    "each browser test runs once, in one of %i shards",
    (shards, expected) => {
        const { exitCode, stdout } = runGate(splitStub, "cat", shards);
        expect(exitCode).toBe(0);
        const parts = stdout.split("verify: e2e shard ").slice(1);
        expect(parts).toHaveLength(shards);
        expect(parts.map((part) => [...part.matchAll(/› test (\d)/g)].map(([, name]) => name))).toEqual(expected);
    },
    30_000
);

test("the gate fails if Playwright cannot list the browser tests", () => {
    const { exitCode, stdout, stderr } = runGate(`LIST_EXIT=1\n${splitStub}`, "cat", 3);
    expect(exitCode).toBe(1);
    expect(stdout).toContain("Listing tests:");
    expect(stderr).toContain("verify: FAILED: e2e");
}, 30_000);

test("a failed gate prints its whole output and names the failed tests at the end", () => {
    const { exitCode, stdout, stderr } = runGate(
        `
if [ "$1 $2" = "run typecheck" ]; then
    exec "$REAL_BUN" -e 'process.stdout.write("Bun has written\\n")'
elif [ "$1 $2" = "scripts/test/run-backend.ts coverage" ]; then
    echo "(fail) a test that fails [1.00ms]"
    head -c 3000000 /dev/zero | tr '\\0' 'x'
    echo
    exit 1
fi
`,
        "sleep 2; cat"
    );
    expect(exitCode).toBe(1);
    expect(stdout).toContain("Bun has written\n");
    expect(stdout.length).toBeGreaterThan(3_000_000);
    expect(lastLines(stdout)).toEqual(["verify: backend: a test that fails"]);
    expect(stderr).toContain("verify: FAILED: backend");
}, 30_000);

test("a check that fails before the tests ends the gate", () => {
    const { exitCode, stdout } = runGate(`
if [ "$1 $2" = "run typecheck" ]; then
    echo "a type error"
    exit 1
fi
`);
    expect(exitCode).toBe(1);
    expect(stdout).toContain("a type error\n");
    expect(stdout).not.toContain("verify: tests (parallel jobs)");
}, 30_000);

test("a step that is killed before it can report fails the gate", () => {
    const { exitCode, stdout, stderr } = runGate(`
if [ "$1 $2" = "run typecheck" ]; then
    kill -9 "$PPID"
    exit 23
fi
`);
    expect(exitCode).toBe(1);
    expect(stdout).not.toContain("all checks passed");
    expect(stderr).toContain("verify: FAILED: typecheck");
}, 30_000);

test.each([
    ["(alone)", '-z "$IGLO_MONITOR_BINARY"'],
    ["against the binary (alone)", '-n "$IGLO_MONITOR_BINARY"'],
])(
    "a failed rate-limit test %s is named at the end, and the gate keeps its exit code",
    (name, binary) => {
        const { exitCode, stdout, stderr } = runGate(`
if [ "$1 $2" = "scripts/test/run-backend.ts serial" ] && [ ${binary} ]; then
    echo "(fail) a burst [2.00ms]"
    exit 7
fi
`);
        expect(exitCode).toBe(7);
        expect(lastLines(stdout)?.[0]).toContain("a burst");
        expect(stderr).toContain(name);
    },
    30_000
);

test("a failed job without a name of a test or without a log does not hide the others", () => {
    const { exitCode, stdout, stderr } = runGate(`
if [ "$1 $2" = "run typecheck:effect" ]; then
    rm "$TMPDIR/job-effect.log"
    exit 1
elif [ "$1 $2" = "scripts/test/run-backend.ts coverage" ]; then
    echo "Coverage data missing"
    exit 1
elif [ "$1 $2" = "test ./scripts/build/release.test.ts" ]; then
    echo "(fail) a release [1.00ms]"
    exit 1
fi
`);
    expect(exitCode).toBe(1);
    expect(lastLines(stdout)).toEqual([
        "verify: effect: There is no output",
        "verify: release: a release",
        "verify: backend: Coverage data missing",
    ]);
    expect(stderr).toContain("verify: FAILED: effect release backend");
}, 30_000);

test("a browser test that passed on its retry is not named as failed", () => {
    const { exitCode, stdout } = runGate(`
if [ "$1 $2" = "x playwright" ] && [ "$3" = test ]; then
    echo "  1 failed"
    echo "    [specs] › a.spec.ts:1:1 › fails ─────"
    echo "  1 flaky"
    echo "    [specs] › b.spec.ts:1:1 › passes on its retry ─────"
    echo "  3 passed (1.0s)"
    exit 1
fi
`);
    expect(exitCode).toBe(1);
    expect(lastLines(stdout)).toEqual(["verify: e2e: [specs] › a.spec.ts:1:1 › fails"]);
}, 30_000);

test("bytes that are not text hide neither the failed tests nor the summary of a job that passes", () => {
    const { exitCode, stdout } = runGate(`
if [ "$1 $2" = "scripts/test/run-backend.ts coverage" ]; then
    printf 'a \\000 and \\377\\n(fail) after it \\377 [1.00ms]\\n'
    exit 1
elif [ "$1 $2" = "test ./scripts/build/release.test.ts" ]; then
    printf 'a \\000 and \\377\\n 3 pass\\n'
fi
`);
    expect(exitCode).toBe(1);
    expect(stdout).toMatch(/release: ok in \d+s ----\n 3 pass\n/);
    expect(lastLines(stdout)).toEqual([expect.stringMatching(/^verify: backend: after it /)]);
}, 30_000);

test.each(["", "::group::", "##[group]"])(
    "a test file that crashes or cannot be loaded is named next to a failed test, with '%s' before its name",
    (group) => {
        const { exitCode, stdout } = runGate(`
if [ "$1 $2" = "scripts/test/run-backend.ts coverage" ]; then
    cat << 'LOG'
${group}test/backend-test/crash.test.ts:
✗ test/backend-test/crash.test.ts (worker crashed: SIGKILL)

${group}test/backend-test/load.test.ts:

# Unhandled error between tests
-------------------------------
error: cannot load
-------------------------------

${group}test/backend-test/plain.test.ts:
(fail) group > ordinary [0.12ms]

 1 pass
 3 fail
LOG
    exit 1
fi
`);
        expect(exitCode).toBe(1);
        expect(lastLines(stdout)?.sort()).toEqual([
            "verify: backend: group > ordinary",
            "verify: backend: test/backend-test/crash.test.ts (worker crashed: SIGKILL)",
            "verify: backend: test/backend-test/load.test.ts: unhandled error between tests",
        ]);
    },
    30_000
);

test.each([
    ["is named", "scripts/build/release.test.ts:", ["scripts/build/release.test.ts: unhandled error between tests"]],
    [
        "without its name in the output is explained by the last lines",
        "no header",
        [
            "no file name: unhandled error between tests",
            "no header",
            "# Unhandled error between tests",
            "error: cannot load",
        ],
    ],
])(
    "a release test that cannot be loaded %s",
    (_name, header, expected) => {
        const { exitCode, stdout } = runGate(`
if [ "$1 $2" = "test ./scripts/build/release.test.ts" ]; then
    printf '${header}\\n# Unhandled error between tests\\nerror: cannot load\\n'
    exit 1
fi
`);
        expect(exitCode).toBe(1);
        expect(lastLines(stdout)).toEqual(expected.map((line) => `verify: release: ${line}`));
    },
    30_000
);
