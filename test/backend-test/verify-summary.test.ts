import { expect, onTestFinished, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "../..");

/** Runs the gate with a script in place of Bun. The gate gets its output read by `reader`. */
function runGate(bunStub: string, reader = "cat") {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "verify-summary-")));
    onTestFinished(() => fs.rmSync(repo, { recursive: true, force: true }));
    const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));
    const env = {
        ...Object.fromEntries(inherited),
        BUN_BIN: path.join(repo, "bun"),
        IGLO_E2E_SHARDS: "1",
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
    expect(stdout).toEndWith("\nverify: backend: (fail) a test that fails [1.00ms]\n");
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
