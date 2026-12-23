import { readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import floors from "./coverage-floors.json" with { type: "json" };

const root = path.resolve(import.meta.dir, "../..");
const testFile = /(?:[._](?:test|spec)|^(?:test|spec))\.[cm]?[jt]sx?$/;
const artifactDirectories = new Set(["dist", "dist-ssr", "coverage", "private", "out", "tmp"]);

const sourceFile = /\.[cm]?[jt]sx?$/;
const sourceScanner = new Bun.Transpiler({ loader: "ts" });
const jsxScanner = new Bun.Transpiler({ loader: "tsx" });

const testHarnesses = new Set([
    "test/backend-test/socket-handler-harness.ts",
    "test/integration-test/auth-security/harness.ts",
    "test/integration-test/maintenance/harness.ts",
]);

function importsBunTest(file: string) {
    if (testHarnesses.has(file) || !sourceFile.test(file)) {
        return false;
    }
    const source = readFileSync(path.join(root, file), "utf8");
    if (!source.includes("bun:test")) {
        return false;
    }
    const scanner = file.endsWith("x") ? jsxScanner : sourceScanner;
    return scanner.scanImports(source).some(({ path }) => path === "bun:test");
}

function* discover(directory = ""): Generator<string> {
    for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
        if (entry.name.startsWith(".")) {
            continue;
        }
        const file = path.posix.join(directory, entry.name);
        if (entry.isDirectory()) {
            const artifact = directory === "" && (artifactDirectories.has(entry.name) || entry.name.startsWith("data"));
            if (entry.name !== "node_modules" && !artifact) {
                yield* discover(file);
            }
        } else if (entry.isFile() && (testFile.test(entry.name) || file === browserSetup || importsBunTest(file))) {
            yield file;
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
const ungrouped = files.filter(
    (file) => !group(file) || (file !== browserSetup && !testFile.test(path.basename(file)))
);
if (ungrouped.length) {
    throw new Error(
        `Test files with no verification group:\n${ungrouped.join("\n")}\n` +
            "Use Bun test filenames under test/backend-test/ or test/integration-test/, " +
            "or Playwright test filenames under test/e2e/specs/."
    );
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
