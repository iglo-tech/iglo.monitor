import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const hook = path.resolve(import.meta.dirname, "../../.githooks/pre-push");

test("the pre-push hook keeps git's repository variables out of the gate", () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pre-push-")));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    const run = (command: Array<string>, extra: Record<string, string> = {}, stdin = "") => {
        const result = Bun.spawnSync(command, { cwd: repo, env: { ...env, ...extra }, stdin: Buffer.from(stdin) });
        expect(result.exitCode).toBe(0);
        return result.stdout.toString().trim();
    };
    try {
        run(["git", "init", "-q"]);
        fs.mkdirSync(path.join(repo, "scripts"));
        fs.writeFileSync(path.join(repo, "scripts/verify"), "env > gate-env.txt\n");
        run(["git", "add", "."]);
        const identity = [
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "core.hooksPath=/dev/null",
        ];
        run(["git", ...identity, "commit", "-q", "-m", "base"]);
        const head = run(["git", "rev-parse", "HEAD"]);

        run(
            ["sh", hook],
            { GIT_DIR: path.join(repo, ".git"), GIT_WORK_TREE: repo },
            `refs/heads/work ${head} refs/heads/work ${"0".repeat(40)}\n`
        );
        const gate = fs.readFileSync(path.join(repo, "gate-env.txt"), "utf8");
        expect(gate).not.toContain("GIT_DIR=");
        expect(gate).not.toContain("GIT_WORK_TREE=");
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});
