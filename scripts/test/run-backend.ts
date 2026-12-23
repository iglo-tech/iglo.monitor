import { readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import floors from "./coverage-floors.json" with { type: "json" };

const root = path.resolve(import.meta.dir, "../..");
const testFile = /(?:[._](?:test|spec)|^(?:test|spec))\.[cm]?[jt]sx?$/;
const artifactDirectories = new Set(["dist", "dist-ssr", "coverage", "private", "out", "tmp"]);

const sourceFile = /\.[cm]?[jt]sx?$/;
const sourceScanner = new Bun.Transpiler({ loader: "ts" });
const jsxScanner = new Bun.Transpiler({ loader: "tsx" });

const ciScanner = new Bun.Transpiler({
    loader: "ts",
    define: { "process.env.CI": "__ci", "Bun.env.CI": "__ci" },
});

const problems: Array<string> = [];

const runner = /^(?:bun:test|@playwright\/test)$/;
const runnerImport = /^import (?:\{ (.*) \}|\* as (\w+)) from "(?:bun:test|@playwright\/test)";$/gm;
const testCall =
    /\b__runner\.(?:test|it|describe)(?:\.(?:only|skip|todo|if|skipIf|todoIf|each|failing|concurrent|serial|parallel|fixme|fail|describe))*\(/;

/**
 * Whether the file defines tests, whatever its name. A shared `harness.ts` may use hooks such as `afterEach`, and a
 * Playwright helper may call `test.extend`. The transpiler renames only names that the file does not declare itself, so
 * a method, a parameter or a text called `test` does not count.
 */
function definesTests(file: string) {
    if (!sourceFile.test(file)) {
        return false;
    }
    const source = readFileSync(path.join(root, file), "utf8");
    // Most files have neither a runner nor such a call, so they need no parser.
    if (!/\b(?:test|it|describe)\s*[.(]|bun:test|@playwright\/test/.test(source)) {
        return false;
    }
    const loader = file.endsWith("x") ? "tsx" : "ts";
    const names = new Map(["test", "it", "describe"].map((name) => [name, `__runner.${name}`]));
    const transpiler = loader === "tsx" ? jsxScanner : sourceScanner;
    const code = transpiler.transformSync(source);
    const imports = transpiler.scanImports(code).filter((entry) => runner.test(entry.path));
    let found = 0;
    const withoutImports = code.replaceAll(runnerImport, (_line, named?: string, namespace?: string) => {
        found++;
        if (namespace) {
            names.set(namespace, "__runner");
        }
        for (const specifier of named?.split(", ") ?? []) {
            const [imported, local = imported] = specifier.split(" as ");
            names.set(local, `__runner.${imported}`);
        }
        return "";
    });
    // Any other form, such as a re-export or a dynamic import, can hand the test functions on.
    return (
        imports.length > found ||
        testCall.test(new Bun.Transpiler({ loader, define: Object.fromEntries(names) }).transformSync(withoutImports))
    );
}

/** Whether code in the file, not only a text in it, reads the CI variable. */
function readsCI(file: string) {
    const source = readFileSync(path.join(root, file), "utf8");
    return /\bCI\b/.test(source) && ciScanner.transformSync(source).includes("__ci");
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
        } else if (entry.isFile() && definesTests(file)) {
            problems.push(
                `${file}: rename it to *.test.ts, or *.spec.ts for Playwright, because it defines tests. ` +
                    "A shared harness may use hooks from bun:test, but must not call test, it or describe."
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
if (mode !== "backend" && mode !== "parallel" && mode !== "serial" && mode !== "docker" && mode !== "coverage") {
    throw new Error("Expected test group: backend, parallel, serial, docker or coverage");
}

const files = [...discover()].sort();
for (const file of files.filter((name) => !group(name))) {
    problems.push(
        `${file}: move it. Bun tests belong under test/backend-test/ or test/integration-test/, ` +
            "and Playwright tests under test/e2e/specs/."
    );
}
for (const file of files.filter((name) => /^(?:parallel|serial)$/.test(group(name) ?? ""))) {
    if (readsCI(file)) {
        problems.push(`${file}: do not read the CI variable. This script always sets it, so the test would never run.`);
    }
}
if (problems.length > 0) {
    throw new Error(`These files would not run as tests:\n${problems.sort().join("\n")}`);
}

function run(selected: "parallel" | "serial" | "docker", extraOptions: string[] = []) {
    const paths = files.filter((file) => group(file) === selected);
    if (paths.length === 0) {
        throw new Error(`No test files found for group: ${selected}`);
    }
    const flags = {
        parallel: ["--parallel"],
        serial: [],
        docker: ["--parallel=1"],
    }[selected];
    const result = Bun.spawnSync(
        [process.execPath, "test", ...flags, ...options, ...extraOptions, ...paths.map((file) => `./${file}`)],
        {
            cwd: root,
            env: selected === "docker" ? process.env : { ...process.env, CI: "true" },
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
        }
    );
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
