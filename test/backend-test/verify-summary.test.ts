import { describe, expect, onTestFinished, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "../..");

/** Runs the gate with a script in place of Bun, for `paths` only if there are any. Its output is read by `reader`. */
function runGate(
    bunStub: string,
    reader = "cat",
    shards = "1",
    files: Record<string, string> = {},
    paths: Array<string> = [],
    part = ""
) {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "verify-summary-")));
    onTestFinished(() => fs.rmSync(repo, { recursive: true, force: true }));
    // Playwright refuses to run where bun test --parallel has set the worker ID of Jest.
    const inherited = Object.entries(process.env).filter(
        ([name]) => !name.startsWith("GIT_") && name !== "JEST_WORKER_ID"
    );
    const env = {
        ...Object.fromEntries(inherited),
        BUN_BIN: path.join(repo, "bun"),
        IGLO_E2E_SHARDS: shards,
        REAL_BUN: process.execPath,
    };
    const copied = ["scripts/verify", "scripts/test/e2e-shards.ts", ".githooks/lib.sh"].map((file) => [
        file,
        fs.readFileSync(path.join(projectRoot, file), "utf8"),
    ]);
    for (const [file = "", content = ""] of [...copied, ...Object.entries(files)]) {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), content);
    }
    fs.symlinkSync(path.join(projectRoot, "node_modules"), path.join(repo, "node_modules"));
    fs.writeFileSync(env.BUN_BIN, `#!/bin/sh\n${bunStub}`, { mode: 0o755 });
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo, env }).exitCode).toBe(0);
    fs.writeFileSync(path.join(repo, "paths"), paths.join("\n"));
    const mode = paths.length > 0 ? "--paths paths" : part;
    const command = `{ sh scripts/verify ${mode}; echo "$?" > exit-code; } | { ${reader}; }`;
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

/**
 * Runs the browser tests of the gate with the real Playwright. The tests need no browser and write down their names.
 * Playwright runs under Bun here, wherever Node is installed. Bun gives a test in a helper the place of its spec file.
 */
function runBrowserTests(shards: string, specs: Record<string, string>) {
    const start = `import fs from "node:fs";
import { test } from "@playwright/test";
const ran = (name: string) => () => fs.appendFileSync("ran", name + " " + process.env.IGLO_E2E_PORT + "\\n");
`;
    const files = Object.entries(specs).map(([name, body]) => [`test/e2e/specs/${name}`, start + body]);
    const { repo, ...result } = runGate(
        `case "$*" in "x playwright test "* | "scripts/test/e2e-shards.ts "*) exec "$REAL_BUN" --bun "$@" ;; esac`,
        "cat",
        shards,
        {
            "package.json": `{ "type": "module" }`,
            "config/playwright.config.ts": `export default {
    testDir: "../test/e2e/specs",
    workers: 1,
    projects: [
        { name: "run-once setup", testMatch: /once\\.ts/ },
        { name: "specs", dependencies: ["run-once setup"] },
    ],
};`,
            "test/e2e/specs/setup.once.ts": `${start}test("setup", ran("setup"));`,
            ...Object.fromEntries(files),
        }
    );
    const log = path.join(repo, "ran");
    const ran = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").sort() : [];
    return { ...result, ran };
}

const manyTests = {
    "a.spec.ts": `import { shared } from "./helper";
test.describe("Form", () => {
    for (const name of ["a1", "a2", "a3"]) test(name, ran(name));
    shared();
});
test.skip("never runs", ran("skipped"));`,
    "b.spec.ts": `import { shared } from "./helper";
test("b1", ran("b1"));
test.fail("b2", () => { ran("b2")(); throw new Error("expected"); });
test.describe("Form", shared);`,
    "helper.ts": `export const shared = () => test("in a helper", ran("helper"));`,
};

test.each([
    ["1", ["a1 30101", "a2 30101", "a3 30101", "b1 30101", "b2 30101", "helper 30101", "helper 30101", "setup 30101"]],
    [
        "3",
        [
            "a1 30102",
            "a2 30103",
            "a3 30101",
            "b1 30103",
            "b2 30101",
            "helper 30102",
            "helper 30102",
            "setup 30101",
            "setup 30102",
            "setup 30103",
        ],
    ],
])(
    "each browser test runs once, and the setup in each of %s shards",
    (shards, expected) => {
        const { exitCode, stderr, ran } = runBrowserTests(shards, manyTests);
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(ran).toEqual(expected);
    },
    60_000
);

test("the gate fails and names each browser test that did not pass exactly once", () => {
    const { exitCode, stdout, stderr } = runBrowserTests("3", {
        "helper.ts": `export const shared = () => test("in a helper", ran("helper"));`,
        "b.spec.ts": `import { shared } from "./helper";
if (process.env.IGLO_E2E_PORT) shared();`,
        "a.spec.ts": `import { shared } from "./helper";
if (!process.env.IGLO_E2E_PORT) shared();
test("fails and then skips itself", () => { test.skip(test.info().retry > 0); throw new Error("a failure"); });
if (!process.env.IGLO_E2E_PORT) test("missing in its shard", ran("missing"));
if (process.env.IGLO_E2E_PORT) test("only in the shards", ran("extra"));
test("skips itself in its shard", () => test.skip(process.env.IGLO_E2E_PORT !== undefined));
test("Playwright splits › this name", ran("name"));
test("Form", ran("short"));
test.describe("Form", () => { test("is left out with the test above", ran("long")); });
test("fine", ran("fine"));`,
    });
    expect(exitCode).toBe(1);
    expect(stdout.match(/^verify: browser test .*/gm)?.map((line) => line.replace(/:\d+:\d+ › /, " › "))).toEqual([
        "verify: browser test passed 1 times too few: [specs] › a.spec.ts › in a helper",
        "verify: browser test passed 1 times too few: [specs] › a.spec.ts › fails and then skips itself",
        "verify: browser test passed 1 times too few: [specs] › a.spec.ts › missing in its shard",
        "verify: browser test passed 1 times too few: [specs] › a.spec.ts › skips itself in its shard",
        "verify: browser test passed 2 times too often: [specs] › a.spec.ts › Playwright splits › this name",
        "verify: browser test passed 1 times too few: [specs] › a.spec.ts › Form › is left out with the test above",
        "verify: browser test passed 3 times too often: [specs] › a.spec.ts › only in the shards",
        "verify: browser test passed 3 times too often: [specs] › b.spec.ts › in a helper",
    ]);
    expect(stderr).toContain("verify: FAILED: e2e");
}, 60_000);

test.each([
    ["only one test is selected", { "a.spec.ts": `test.only("a", ran("a"));` }, "a.spec.ts:4"],
    ["there are no tests", {}, "verify: Playwright lists no browser tests"],
    [
        "tests are serial",
        { "a.spec.ts": `test.describe.serial("Form", () => { test("a", ran("a")); });` },
        "verify: serial browser tests cannot be split over the shards: test/e2e/specs/a.spec.ts",
    ],
    [
        "a file is configured to be serial",
        { "a.spec.ts": `test.describe.configure({ mode: "serial" }); test("a", ran("a"));` },
        "verify: serial browser tests cannot be split over the shards: test/e2e/specs/a.spec.ts",
    ],
])(
    "the gate fails before the browser tests start if %s",
    (_case, specs, message) => {
        const { exitCode, stdout, ran } = runBrowserTests("3", specs);
        expect(exitCode).toBe(1);
        expect(stdout).toContain(message);
        expect(ran).toEqual([]);
    },
    60_000
);

test.each(["0", "-1", "03", "1.5", "three", " 3"])("the gate refuses to run '%s' browser test shards", (shards) => {
    const { exitCode, stdout, stderr } = runGate("", "cat", shards);
    expect({ exitCode, stdout }).toEqual({ exitCode: 2, stdout: "" });
    expect(stderr).toContain(`IGLO_E2E_SHARDS must be a whole number from 1, not '${shards}'`);
});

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
if [ "$1 $2 $3" = "x playwright test" ] && [ "$IGLO_E2E_PORT" ]; then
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

/** The first two parts of a path, or the ending of a document. */
const area = (file: string) => {
    if (file.endsWith(".md")) {
        return "*.md";
    }
    const [first = "", second] = file.split("/");
    const isSplit = ["scripts", "src", "test"].includes(first);
    return second === undefined ? first : `${first}/${isSplit ? second : ""}`;
};

describe("the paths of a push choose the tests:", () => {
    const git = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: projectRoot });
    const tracked = git.stdout.toString().split("\0").filter(Boolean);
    const lists = Bun.spawnSync([
        "sh",
        "-c",
        `eval "$(grep '^no_.*_tests=' "$1")"; printf '%s\\n' "$no_e2e_tests" "$no_binary_tests"`,
        "sh",
        path.join(projectRoot, "scripts/verify"),
    ]);
    const [noBrowser = "", noBinary = ""] = lists.stdout.toString().trim().split("\n");
    const skipsBrowser = (file: string) => new RegExp(noBrowser).test(file);
    const skipsBinary = (file: string) => new RegExp(noBinary).test(file);

    test("only these start neither the browser tests nor those of the binary", () => {
        expect(noBrowser).toStartWith("^(docs/|");
        expect(noBinary).toStartWith("^(docs/|");
        const areas = new Set(tracked.filter((file) => skipsBrowser(file) && skipsBinary(file)).map(area));
        expect([...areas].sort()).toEqual([
            "*.md",
            ".editorconfig",
            ".github/",
            ".gitignore",
            ".oxfmtrc.json",
            ".stylelintrc",
            "LICENSE",
            "docs/",
            "ecosystem.config.ts",
            "oxlint.config.ts",
            "renovate.json",
            "scripts/admin",
            "scripts/benchmark",
            "scripts/dev",
            "scripts/install-git-hooks.sh",
            "scripts/lint",
            "scripts/typecheck",
            "skills/",
            "src/types",
            "test/backend-test",
            "test/manual-test-grpc",
            "test/manual-test-radius",
            "test/manual-test-radius-tls",
            "test/test-radius.dockerfile",
        ]);
    });

    /** What a file imports at run time from `src/`. */
    function importedSources(file: string) {
        const text = fs.readFileSync(path.join(projectRoot, file), "utf8");
        const code = file.endsWith(".vue") ? (/<script[^>]*>(.*)<\/script>/s.exec(text)?.[1] ?? "") : text;
        return new Bun.Transpiler({ loader: "ts" })
            .scanImports(code)
            .filter((entry) => entry.path.startsWith("@/"))
            .map((entry) => Bun.resolveSync(entry.path, projectRoot))
            .map((resolved) => path.relative(projectRoot, resolved));
    }

    test.each([
        ["browser tests", skipsBrowser],
        ["tests of the binary", skipsBinary],
    ])("what a file that starts the %s imports starts them too", (_name, skips) => {
        const sources = tracked.filter((file) => /^src\/.*(?<!\.d)\.(ts|vue)$/.test(file) && !skips(file));
        expect(sources.length).toBeGreaterThan(100);
        const missed = sources.flatMap((file) =>
            importedSources(file)
                .filter(skips)
                .map((imported) => `${file} imports ${imported}`)
        );
        expect(missed).toEqual([]);
    });

    test.each([
        ["src/server/notifications/providers/webhook.ts", false, true],
        ["src/server/monitor-types/tcp.ts", false, true],
        ["src/modules/dayjs/plugin/timezone/index.ts", true, true],
        ["tsconfig.json", true, true],
        ["bunfig.toml", true, true],
        ["scripts/test/run-backend.ts", true, true],
        ["test/backend-test/fixtures/upstream-kuma-schemas/2.4.sql", false, true],
        ["config/vite.config.ts", true, true],
        ["public/icon.svg", true, true],
        ["src/index.html", true, true],
        ["src/pages/Settings.vue", true, false],
        ["renovate.json", false, false],
    ])(
        "%s (browser: %p, binary: %p)",
        (file, startsBrowser, startsBinary) => {
            expect(tracked).toContain(file);
            const { exitCode, stdout } = runGate("", "cat", "1", {}, [file]);
            expect(exitCode).toBe(0);
            expect({
                browser: stdout.includes("---- e2e: ok in "),
                binary: stdout.includes("---- binary: ok in "),
            }).toEqual({ browser: startsBrowser, binary: startsBinary });
        },
        30_000
    );
});

/** Every command of the gate, without the scratch directory in it. The Playwright reports are numbered by shard. */
const commands = (part: string) => {
    const { repo, exitCode } = runGate(
        `echo "\${IGLO_MONITOR_BINARY:+binary }$*" | sed "s#$TMPDIR#scratch#g" >> started`,
        "cat",
        "2",
        {},
        [],
        part
    );
    expect(exitCode).toBe(0);
    const started = fs.readFileSync(path.join(repo, "started"), "utf8").replaceAll(repo, "repo");
    return new Set(started.trim().split("\n"));
};

const isBrowserTest = (command: string) => /^(x playwright test|scripts\/test\/e2e-shards\.ts) /.test(command);

/** All that the whole gate starts. A step that disappears from here is no longer checked by any run. */
const wholeGate = [
    "--version",
    "binary run test:auth-security-binary --path-ignore-patterns=**/rate-limits.test.ts",
    "binary run test:contracts-binary",
    "binary run test:notification-provider-binary",
    "binary scripts/test/run-backend.ts serial",
    "binary test --parallel ./test/integration-test/server-shutdown.test.ts ./test/integration-test/failed-start.test.ts ./test/integration-test/https-listener.test.ts ./test/integration-test/configuration.test.ts",
    "run lint",
    "run typecheck",
    "run typecheck:effect",
    "run typecheck:ratchet",
    "scripts/build/build-binary.ts --outfile=repo/dist/verify/iglo.monitor",
    "scripts/test/e2e-shards.ts check scratch/e2e-list.json scratch/e2e-report-1.json scratch/e2e-report-2.json",
    "scripts/test/e2e-shards.ts split scratch/e2e-list.json 2 scratch/e2e-list",
    "scripts/test/run-backend.ts coverage",
    "scripts/test/run-backend.ts serial",
    "test ./scripts/build/release.test.ts",
    "x playwright install chromium",
    "x playwright test --config ./config/playwright.config.ts --list --forbid-only --reporter=line,json",
    "x playwright test --config ./config/playwright.config.ts --test-list-invert scratch/e2e-list-1 --retries=2 --forbid-only --reporter=line,json",
    "x playwright test --config ./config/playwright.config.ts --test-list-invert scratch/e2e-list-2 --retries=2 --forbid-only --reporter=line,json",
];

describe("the two parts of the gate that CI runs", () => {
    // The end-to-end part does not need the binary, so it builds only what the binary build also makes.
    const ownBuild = ["run build:kuma-db", "run build:frontend"];

    test("start everything that the whole gate starts", () => {
        const [full = [], browser = [], rest = []] = ["--full", "--only-e2e", "--without-e2e"].map((part) =>
            [...commands(part)].sort()
        );
        expect(full).toEqual(wholeGate);
        expect(rest).toEqual(full.filter((command) => !isBrowserTest(command)));
        // Each part has a machine of its own, so both install the browser. The backend tests use it too.
        const shared = ["--version", "x playwright install chromium"];
        expect(browser).toEqual([...full.filter(isBrowserTest), ...ownBuild, ...shared].sort());
    }, 60_000);

    test("are both in the workflow", () => {
        const workflow = Bun.YAML.parse(fs.readFileSync(path.join(projectRoot, ".github/workflows/ci.yml"), "utf8"));
        expect(workflow).toMatchObject({
            jobs: {
                verify: {
                    strategy: { "fail-fast": false, matrix: { part: ["--only-e2e", "--without-e2e"] } },
                    steps: expect.arrayContaining([
                        expect.objectContaining({ run: "scripts/verify ${{ matrix.part }}" }),
                    ]),
                },
            },
        });
    });
});

test("a build that fails ends the gate before the tests, and its output is shown", () => {
    const { exitCode, stdout, stderr } = runGate(`
if [ "$1" = "scripts/build/build-binary.ts" ]; then
    echo "a build error"
    exit 1
fi
`);
    expect(exitCode).toBe(1);
    expect(stdout).toContain("a build error\n");
    expect(stdout).not.toContain("verify: tests (parallel jobs)");
    expect(stderr).toContain("verify: FAILED: build");
}, 30_000);

test.each([
    ["the binary", "'scripts/build/build-binary.ts '*", []],
    ["the frontend", "'run build:frontend'", ["src/pages/Settings.vue"]],
])(
    "a check that fails stops the build of %s and waits for its end",
    (_name, build, paths) => {
        const { repo, exitCode } = runGate(
            `
case "$*" in
    ${build})
        trap 'sleep 0.3; touch build-ended; exit 143' TERM
        touch build-started
        while :; do sleep 0.05; done
        ;;
    "run typecheck")
        while [ ! -e build-started ]; do sleep 0.05; done
        exit 1
        ;;
esac
`,
            "cat",
            "1",
            {},
            paths
        );
        expect(exitCode).toBe(1);
        // The gate writes its exit code when it has ended. Both can fall into the same tick of the file system clock.
        const time = (file: string) => fs.statSync(path.join(repo, file), { bigint: true }).mtimeNs;
        expect(time("exit-code")).toBeGreaterThanOrEqual(time("build-ended"));
    },
    30_000
);
