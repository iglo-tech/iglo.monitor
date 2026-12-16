// Linux only. Pass the original, same-compiler control and AOT executable paths in that order.
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const binaries = process.argv.slice(2).map((file) => resolve(file));
assert.equal(binaries.length, 3);
const tickMs = 1000 / Number((await Bun.$`getconf CLK_TCK`.text()).trim());
const paths = ["/api/entry-page", "/"];
const bodies = new Map<string, string>();
function cpu(pid: number) {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return (Number(fields[11]) + Number(fields[12])) * tickMs;
}
function memory(pid: number, field: string) {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    return Number(status.match(new RegExp(field + ":\\s+(\\d+)"))?.[1]) / 1024;
}
async function run(binary: string) {
    const cwd = mkdtempSync(resolve(tmpdir(), "monitor-bench-"));
    copyFileSync("src/db/kuma.db", resolve(cwd, "kuma.db"));
    const db = new Database(resolve(cwd, "kuma.db"));
    db.run("INSERT INTO setting (key,value) VALUES ('checkUpdate','false')");
    db.close();
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const origin = "http://127.0.0.1:" + listener.port;
    const port = listener.port;
    listener.stop(true);
    const start = performance.now();
    const child = Bun.spawn([binary, "--host=127.0.0.1", "--port=" + port, "--data-dir=" + cwd], {
        cwd,
        env: { ...process.env, BROWSER: "true" },
        stdout: "ignore",
        stderr: "inherit",
    });
    async function request(path: string) {
        const response = await fetch(origin + path, { signal: AbortSignal.timeout(3000) });
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.ok(body.length > 0);
        if (!bodies.has(path)) {
            bodies.set(path, body);
        }
        assert.equal(body, bodies.get(path));
    }
    try {
        for (;;) {
            try {
                await request(paths[0]);
                break;
            } catch (error) {
                if (
                    child.exitCode !== null ||
                    performance.now() - start > 10000 ||
                    error instanceof assert.AssertionError
                ) {
                    throw error;
                }
                await Bun.sleep(2);
            }
        }
        const readyMs = performance.now() - start;
        await Bun.sleep(250);
        const idleMiB = memory(child.pid, "VmRSS");
        for (let i = 0; i < 200; i++) {
            await request(paths[i % 2]);
        }
        const times: number[] = [];
        const before = cpu(child.pid);
        const begin = performance.now();
        for (let i = 0; i < 4000; i++) {
            const t = performance.now();
            await request(paths[i % 2]);
            times.push((performance.now() - t) * 1000);
        }
        const rps = (times.length * 1000) / (performance.now() - begin);
        const cpuMs = cpu(child.pid) - before;
        const peakMiB = memory(child.pid, "VmHWM");
        times.sort((a, b) => a - b);
        return {
            readyMs,
            medianUs: times[1999],
            p95Us: times[3799],
            rps,
            cpuMs,
            idleMiB,
            peakMiB,
            bytes: statSync(binary).size,
        };
    } finally {
        child.kill("SIGKILL");
        await child.exited;
        rmSync(cwd, { recursive: true, force: true });
    }
}
for (let round = -1; round < 12; round++) {
    for (const i of [
        [0, 1, 2],
        [2, 1, 0],
        [1, 2, 0],
        [0, 2, 1],
        [2, 0, 1],
        [1, 0, 2],
    ][(round + 6) % 6]) {
        console.log(JSON.stringify({ round, i, ...(await run(binaries[i])) }));
    }
}
for (const [path, body] of bodies) {
    console.error(path, Bun.SHA256.hash(body, "hex"));
}
