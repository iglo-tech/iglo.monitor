import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const binary = resolve(process.argv[2]);
const cwd = mkdtempSync(join(tmpdir(), "monitor-aot-"));
try {
    const database = join(cwd, "kuma.db");
    copyFileSync("src/db/kuma.db", database);
    const db = new Database(database);
    db.run("INSERT INTO setting (key,value) VALUES ('checkUpdate','false')");
    db.close();

    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    const server = Bun.spawn([binary, "--host=127.0.0.1", `--port=${port}`, `--data-dir=${cwd}`], {
        cwd,
        env: { ...process.env, BROWSER: "true", BUN_AOT_VERBOSE: "1" },
        stdout: "inherit",
        stderr: "pipe",
    });
    const logs = new Response(server.stderr).text();
    try {
        const deadline = Date.now() + 30000;
        const url = `http://127.0.0.1:${port}/dashboard`;
        let ready = false;
        while (!ready) {
            const response = await fetch(url, { signal: AbortSignal.timeout(3000) }).catch(() => null);
            if (response) {
                assert.equal(response.status, 200);
                assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
                assert.match(await response.text(), /<div id="app"/);
                const icon = await fetch(new URL("/favicon.ico", url), { signal: AbortSignal.timeout(3000) });
                assert.equal(icon.status, 200);
                assert.deepEqual(await icon.bytes(), await Bun.file("public/favicon.ico").bytes());
                ready = true;
                continue;
            }
            if (server.exitCode !== null || Date.now() > deadline) {
                throw new Error("Server failed to start");
            }
            await Bun.sleep(50);
        }
    } finally {
        server.kill("SIGKILL");
        await server.exited;
        const stderr = await logs;
        console.error(stderr);
        assert.match(stderr, /\[aot\] image: /);
    }
} finally {
    rmSync(cwd, { recursive: true, force: true });
}
