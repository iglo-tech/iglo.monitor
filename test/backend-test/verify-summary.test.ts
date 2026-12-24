import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "../..");

/** Takes the place of Bun, so that every check passes at once and one browser test passes on its retry. */
const bunStub = `#!/bin/sh
if [ "$1 $2" = "x playwright" ]; then
    mkdir -p "$IGLO_E2E_OUTPUT_DIR/playwright-test-results/flaky"
    touch "$IGLO_E2E_OUTPUT_DIR/playwright-test-results/flaky/trace.zip"
    echo "  1 flaky"
fi
`;

test("a passing gate says where the trace of a flaky browser test is", () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "verify-summary-")));
    const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));
    const env = { ...Object.fromEntries(inherited), BUN_BIN: path.join(repo, "bun"), IGLO_E2E_SHARDS: "1" };
    try {
        for (const file of ["scripts/verify", ".githooks/lib.sh"]) {
            fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
            fs.copyFileSync(path.join(projectRoot, file), path.join(repo, file));
        }
        fs.writeFileSync(env.BUN_BIN, bunStub, { mode: 0o755 });
        expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo, env }).exitCode).toBe(0);
        const { exitCode, stdout, stderr } = Bun.spawnSync(["sh", "scripts/verify"], { cwd: repo, env });
        expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
        const trace = path.join(repo, "private/e2e-shard-1/playwright-test-results/flaky/trace.zip");
        expect(stdout.toString()).toContain(`\nverify: trace of a failed attempt: ${trace}\n`);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
}, 30_000);
