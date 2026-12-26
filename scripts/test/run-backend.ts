import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";

import floors from "./coverage-floors.json" with { type: "json" };

const root = path.resolve(import.meta.dir, "../..");
const testFile = /(?:[._](?:test|spec)|^(?:test|spec))\.[cm]?[jt]sx?$/;
const artifactDirectories = new Set(["dist", "dist-ssr", "coverage", "private", "out", "tmp"]);

const sourceFile = /\.[cm]?[jt]sx?$/;
const sourceScanner = new Bun.Transpiler({ loader: "ts" });
const jsxScanner = new Bun.Transpiler({ loader: "tsx" });

const problems: Array<string> = [];

const runners = new Set(["bun:test", "@playwright/test"]);
/** Files without a test filename that may import a runner. A file that imports one of them needs a test filename too. */
const helpers = new Set([
    "config/playwright.config.ts",
    "test/backend-test/socket-handler-harness.ts",
    "test/e2e/tag-helpers.ts",
    "test/e2e/util-test.ts",
    "test/held-store.ts",
    "test/integration-test/auth-security/harness.ts",
    "test/integration-test/contracts/monitor-checks.ts",
    "test/integration-test/contracts/provider-recording.ts",
    "test/integration-test/contracts/stand-ins/grpc.ts",
    "test/integration-test/contracts/stand-ins/kafka.ts",
    "test/integration-test/contracts/stand-ins/mqtt.ts",
    "test/integration-test/contracts/stand-ins/postgres.ts",
    "test/integration-test/contracts/stand-ins/redis.ts",
    "test/integration-test/maintenance/harness.ts",
]);
const testGlobals = { test: "__test", it: "__it", describe: "__describe" };

/**
 * Whether the file needs a test filename: it imports a runner or a helper, or uses Bun's test globals. This catches
 * honest mistakes. It does not look for tests inside the listed helpers.
 */
function belongsToTests(file: string) {
    if (!sourceFile.test(file) || helpers.has(file)) {
        return false;
    }
    const source = readFileSync(path.join(root, file), "utf8").replace(/^#!.*/, "");
    const loader = file.endsWith("x") ? "tsx" : "ts";
    const transpiler = loader === "tsx" ? jsxScanner : sourceScanner;
    const imported = transpiler.scanImports(source).some(({ path: specifier }) => {
        const target = specifier.startsWith("@/")
            ? path.posix.join("src", specifier.slice(2))
            : path.posix.join(path.posix.dirname(file), specifier);
        return runners.has(specifier) || helpers.has(target) || helpers.has(`${target}.ts`);
    });
    if (imported || !/\b(?:test|it|describe)\b/.test(source)) {
        return imported;
    }
    // `define` replaces only a name that the file does not declare itself, which here is the global one.
    return (
        transpiler.transformSync(source) !== new Bun.Transpiler({ loader, define: testGlobals }).transformSync(source)
    );
}

/**
 * Whether the code has a name or a string `CI`, such as `process.env.CI`, `const { CI }` or `env["CI"]`.
 * Only test files are checked, not the modules that they import.
 */
function mentionsCI(file: string) {
    const source = readFileSync(path.join(root, file), "utf8");
    const visit = (node: ts.Node): boolean =>
        ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === "CI") ||
        (ts.forEachChild(node, visit) ?? false);
    return /\bCI\b/.test(source) && visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
}

function* discover(directory = ""): Generator<string> {
    for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") {
            continue;
        }
        const file = path.posix.join(directory, entry.name);
        if (entry.isSymbolicLink()) {
            if (file.startsWith("test/") || testFile.test(entry.name)) {
                problems.push(
                    `${file}: replace the symbolic link with a file. Symbolic links are not searched for tests.`
                );
            }
        } else if (entry.isDirectory()) {
            const artifact = directory === "" && (artifactDirectories.has(entry.name) || entry.name.startsWith("data"));
            if (!artifact) {
                yield* discover(file);
            }
        } else if (entry.isFile() && (testFile.test(entry.name) || file === browserSetup)) {
            yield file;
        } else if (entry.isFile() && belongsToTests(file)) {
            problems.push(
                `${file}: rename it to *.test.ts, or *.spec.ts for Playwright, because it uses a test runner. ` +
                    "If it only helps other tests, add it to `helpers` in scripts/test/run-backend.ts."
            );
        }
    }
}

const serial = "test/integration-test/auth-security/rate-limits.test.ts";
const browserSetup = "test/e2e/specs/setup-process.once.ts";
const binary = "test/integration-test/notification-provider-binary.test.ts";

function group(file: string) {
    if (file === serial) {
        return "serial";
    }
    if (file.startsWith("test/backend-test/docker/")) {
        return "docker";
    }
    if (file === binary || file === browserSetup || file === "scripts/build/release.test.ts") {
        return "dedicated";
    }
    if (file.startsWith("test/e2e/specs/") && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) {
        return "dedicated";
    }
    if (file.startsWith("test/backend-test/") || file.startsWith("test/integration-test/")) {
        return "parallel";
    }
}

function emitsRuntimeCode(file: string) {
    const transpiler = file.endsWith(".tsx") ? jsxScanner : sourceScanner;
    const output = transpiler.transformSync(readFileSync(path.join(root, file), "utf8")).trim();
    return output !== "" && output !== "export {};";
}

function checkCoverage(report: string) {
    const records = new Map<string, Map<string, number>>();
    let counts: Map<string, number> | undefined;
    for (const line of readFileSync(report, "utf8").split("\n")) {
        const [tag, value] = line.split(":", 2);
        if (tag === "SF") {
            counts = new Map();
            records.set(path.relative(root, path.resolve(root, value)), counts);
        } else if (tag === "end_of_record") {
            counts = undefined;
        } else if (/^(LF|LH|FNF|FNH)$/.test(tag)) {
            counts?.set(tag, Number(value));
        }
    }

    const metrics = [
        { name: "lines", hit: "LH", found: "LF" },
        { name: "functions", hit: "FNH", found: "FNF" },
    ] as const;
    for (const [directory, floor] of Object.entries(floors)) {
        const sources = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: path.join(root, directory) })]
            .filter((file) => !file.endsWith(".d.ts"))
            .map((file) => path.join(directory, file));
        const uncovered = sources.filter((file) => !records.has(file) && emitsRuntimeCode(file));
        if (sources.length === 0 || uncovered.length > 0) {
            console.error(`Coverage data missing for ${uncovered.join(", ") || directory}`);
            process.exitCode = 1;
            continue;
        }
        for (const { name, hit, found } of metrics) {
            const covered = sources.reduce((sum, file) => sum + (records.get(file)?.get(hit) ?? 0), 0);
            const total = sources.reduce((sum, file) => sum + (records.get(file)?.get(found) ?? 0), 0);
            const percent = total === 0 ? 100 : (covered / total) * 100;
            console.log(`Coverage ${directory} ${name} ${percent.toFixed(2)}% (floor ${floor[name]}%)`);
            if (percent < floor[name]) {
                process.exitCode = 1;
            }
        }
    }
}

const [mode, ...options] = process.argv.slice(2);
if (
    mode !== "backend" &&
    mode !== "parallel" &&
    mode !== "contracts" &&
    mode !== "serial" &&
    mode !== "docker" &&
    mode !== "coverage"
) {
    throw new Error("Expected test group: backend, parallel, contracts, serial, docker or coverage");
}

const files = [...discover()].sort();
for (const file of files.filter((name) => !group(name))) {
    problems.push(
        `${file}: move it. Bun tests belong under test/backend-test/ or test/integration-test/, ` +
            "and Playwright tests under test/e2e/specs/."
    );
}
for (const file of files.filter((name) => group(name) !== "docker")) {
    if (mentionsCI(file)) {
        problems.push(
            `${file}: do not use the CI variable (any name or exact string "CI" counts). The gate always sets it, so the test could be skipped for good.`
        );
    }
}
if (problems.length > 0) {
    throw new Error(`These files would not run as tests:\n${problems.sort().join("\n")}`);
}

/** For a test without a limit of its own. Bun's 5 s are too short for one that starts processes on a busy machine. */
const timeLimit = "--timeout=20000";

const shownLines = 200;

/** Shows how the output of each server ended that a failed test file started. */
function showServerLogs(directory: string, report: string) {
    if (!existsSync(report)) {
        console.error("The test run ended without a report, so the output of its servers is not shown.");
        return;
    }
    const suites = readFileSync(report, "utf8").matchAll(/<testsuite [^>]*\bfile="([^"]+)"[^>]*\bfailures="[1-9]/g);
    const failed = new Set([...suites].map(([, file]) => file.replaceAll("/", "%")));
    for (const log of readdirSync(directory).sort()) {
        const [file] = log.split("@");
        if (failed.has(file)) {
            const lines = readFileSync(path.join(directory, log), "utf8").trimEnd().split("\n");
            const shown = lines.slice(-shownLines);
            console.error(`\n--- Server of ${file.replaceAll("%", "/")}, ${shown.length} of ${lines.length} lines:`);
            console.error(shown.join("\n"));
        }
    }
}

function run(selected: "parallel" | "contracts" | "serial" | "docker", extraOptions: string[] = []) {
    const paths = files.filter((file) =>
        selected === "contracts" ? file.startsWith("test/integration-test/contracts/") : group(file) === selected
    );
    if (paths.length === 0) {
        throw new Error(`No test files found for group: ${selected}`);
    }
    const flags = {
        parallel: ["--parallel", timeLimit],
        contracts: ["--parallel", timeLimit],
        serial: [timeLimit],
        docker: ["--parallel=1"],
    }[selected];
    const logs = mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-server-logs-"));
    const report = path.join(logs, "report.xml");
    const reporter = ["--reporter=junit", `--reporter-outfile=${report}`];
    const result = Bun.spawnSync(
        [
            process.execPath,
            "test",
            ...flags,
            ...reporter,
            ...options,
            ...extraOptions,
            ...paths.map((file) => `./${file}`),
        ],
        {
            cwd: root,
            env: {
                ...process.env,
                CI: selected === "docker" ? process.env.CI : "true",
                IGLO_TEST_SERVER_LOGS: logs,
            },
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
        }
    );
    if (result.exitCode !== 0) {
        showServerLogs(logs, report);
    }
    rmSync(logs, { recursive: true });
    if (result.exitCode !== 0) {
        process.exit(result.exitCode ?? 1);
    }
}

if (mode === "coverage") {
    const directory = path.resolve(root, process.env.IGLO_TEST_COVERAGE_DIR ?? "coverage/backend");
    const report = path.join(directory, "lcov.info");
    rmSync(report, { force: true });
    run("parallel", ["--coverage-reporter=lcov", `--coverage-dir=${directory}`]);
    checkCoverage(report);
} else if (mode === "backend") {
    run("parallel");
    run("serial");
} else {
    run(mode);
}
