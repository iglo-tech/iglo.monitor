// Linux only. Compares compiled executables in alternating order and prints one JSON line per run.
// Usage: bun scripts/benchmark/compiled-pairs.ts <startup|scheduler|http> --rounds=24 --template=out/kuma.db label=/path/to/binary ...
// Pass the baseline a second time under another label as a control: its difference from the baseline is the noise.
// http sends pushes and requests for the page and a Brotli file. With 6 rounds and three labels it takes about 4 minutes.
// Every executable is first copied into the same directory in the same way. RSS counts mapped pages of the file, and
// how many the kernel maps depends on how the file entered the page cache: the same bytes can differ by 20 MiB.
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const IDLE_SECONDS = 5;
const MONITORS = 50;
const INTERVAL_SECONDS = 1;
const SCHEDULER_WARMUP_SECONDS = 45;
const SCHEDULER_WINDOW_SECONDS = 30;
const HTTP_WARMUP_SECONDS = 1;
const HTTP_WINDOW_SECONDS = 2;
const HTTP_CONNECTIONS = 8;
const PUSH_TOKEN = "benchmark";

type Metrics = Record<string, number>;

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
        rounds: { type: "string", default: "24" },
        template: { type: "string", default: "out/kuma.db" },
    },
});
const [mode, ...variantArguments] = positionals;
if (mode !== "startup" && mode !== "scheduler" && mode !== "http") {
    throw new Error("The first argument must be startup, scheduler or http.");
}
const variants = variantArguments.map((argument) => {
    const separator = argument.indexOf("=");
    return { label: argument.slice(0, separator), binary: resolve(argument.slice(separator + 1)) };
});
const copies = mkdtempSync(join(tmpdir(), "compiled-pairs-binaries-"));
process.on("exit", () => rmSync(copies, { recursive: true, force: true }));
for (const variant of variants) {
    const copy = join(copies, variant.label);
    copyFileSync(variant.binary, copy);
    chmodSync(copy, 0o755);
    variant.binary = copy;
}
if (variants.length < 2) {
    throw new Error("Pass at least two label=binary arguments.");
}
const tickMs = 1000 / Number((await Bun.$`getconf CLK_TCK`.text()).trim());

function cpuMs(pid: number) {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return (Number(fields[11]) + Number(fields[12])) * tickMs;
}

function memoryKiB(pid: number, prefix: string) {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const read = (field: string) => Number(new RegExp(`${field}:\\s+(\\d+)`).exec(status)?.[1]);
    return {
        [`${prefix}RssKiB`]: read("VmRSS"),
        [`${prefix}AnonKiB`]: read("RssAnon"),
        [`${prefix}FileKiB`]: read("RssFile"),
    };
}

function percentile(sorted: Array<number>, fraction: number) {
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}

function freePort() {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const { port } = listener;
    listener.stop(true);
    return port;
}

function prepareDatabase(file: string, targetUrl: string) {
    copyFileSync(values.template, file);
    const db = new Database(file);
    db.run("INSERT INTO setting (key, value) VALUES ('checkUpdate', 'false')");
    if (mode === "scheduler") {
        db.run("INSERT INTO user (id, username, active) VALUES (1, 'benchmark', 1)");
        const insert = db.prepare(
            `INSERT INTO monitor (id, name, user_id, active, interval, retry_interval, timeout, type, url,
                kafka_producer_brokers, kafka_producer_sasl_options, rabbitmq_nodes)
             VALUES (?, ?, 1, 1, ${INTERVAL_SECONDS}, ${INTERVAL_SECONDS}, 10, 'http', ?, '[]', '{}', '[]')`
        );
        for (let id = 1; id <= MONITORS; id++) {
            insert.run(id, `benchmark-${id}`, `${targetUrl}/${id}`);
        }
        insert.finalize();
    }
    if (mode === "http") {
        db.run("INSERT INTO user (id, username, active) VALUES (1, 'benchmark', 1)");
        db.run(
            `INSERT INTO monitor (id, name, user_id, active, interval, type, push_token,
                kafka_producer_brokers, kafka_producer_sasl_options, rabbitmq_nodes)
             VALUES (1, 'benchmark', 1, 1, 3600, 'push', ?, '[]', '{}', '[]')`,
            [PUSH_TOKEN]
        );
    }
    db.close();
}

async function waitUntilReady(url: string, child: Bun.Subprocess) {
    const deadline = performance.now() + 30_000;
    const isReady = () =>
        fetch(url, { signal: AbortSignal.timeout(3000) }).then(
            async (response) => {
                await response.arrayBuffer();
                return response.status === 200;
            },
            () => false
        );
    while (!(await isReady())) {
        if (child.exitCode !== null || performance.now() > deadline) {
            throw new Error(`The server did not start (exit code ${child.exitCode}).`);
        }
        await Bun.sleep(2);
    }
}

async function measureStartup(pid: number): Promise<Metrics> {
    await Bun.sleep(1000);
    const startup = memoryKiB(pid, "startup");
    await Bun.sleep((IDLE_SECONDS - 1) * 1000);
    return { ...startup, ...memoryKiB(pid, "idle") };
}

// The next check is due INTERVAL_SECONDS after the previous one started, so a longer gap
// between two requests from the same monitor is scheduling lag.
async function measureScheduler(pid: number, arrivals: Map<string, Array<number>>): Promise<Metrics> {
    await Bun.sleep(SCHEDULER_WARMUP_SECONDS * 1000);
    arrivals.clear();
    const cpuBefore = cpuMs(pid);
    await Bun.sleep(SCHEDULER_WINDOW_SECONDS * 1000);
    const cpu = cpuMs(pid) - cpuBefore;
    const lags = [...arrivals.values()]
        .flatMap((times) => times.slice(1).map((time, index) => time - times[index] - INTERVAL_SECONDS * 1000))
        .sort((a, b) => a - b);
    return {
        monitors: arrivals.size,
        checks: lags.length,
        lagMedianMs: percentile(lags, 0.5),
        lagP95Ms: percentile(lags, 0.95),
        lagP99Ms: percentile(lags, 0.99),
        lagMaxMs: percentile(lags, 1),
        cpuMs: cpu,
        ...memoryKiB(pid, "loaded"),
    };
}

/** Each connection sends its next request when it has the last answer. The last answers can come after `seconds`. */
async function sendFor(seconds: number, url: string) {
    const latencies: Array<number> = [];
    const begin = performance.now();
    const end = begin + seconds * 1000;
    const connection = async () => {
        while (performance.now() < end) {
            const start = performance.now();
            const response = await fetch(url, { headers: { "Accept-Encoding": "br" }, decompress: false });
            await response.arrayBuffer();
            if (response.status !== 200) {
                throw new Error(`${url} answered with status ${response.status}.`);
            }
            latencies.push(performance.now() - start);
        }
    };
    await Promise.all(Array.from({ length: HTTP_CONNECTIONS }, connection));
    const elapsed = (performance.now() - begin) / 1000;
    return { latencies: latencies.sort((a, b) => a - b), elapsed };
}

async function measureHttp(pid: number, origin: string): Promise<Metrics> {
    const page = await (await fetch(`${origin}/dashboard`)).text();
    const script = /src="[^"]*(\/assets\/[^"]+\.js)"/.exec(page)?.[1];
    if (script === undefined) {
        throw new Error("The page names no script.");
    }
    const compressed = await fetch(origin + script, { headers: { "Accept-Encoding": "br" }, decompress: false });
    await compressed.arrayBuffer();
    if (compressed.headers.get("content-encoding") !== "br") {
        throw new Error(`${script} is not there as a Brotli file.`);
    }
    const metrics: Metrics = {};
    for (const [name, pathname] of [
        ["push", `/api/push/${PUSH_TOKEN}?status=up&msg=OK&ping=1`],
        ["page", "/dashboard"],
        ["file", script],
    ]) {
        await sendFor(HTTP_WARMUP_SECONDS, origin + pathname);
        const cpuBefore = cpuMs(pid);
        const { latencies, elapsed } = await sendFor(HTTP_WINDOW_SECONDS, origin + pathname);
        metrics[`${name}PerSecond`] = latencies.length / elapsed;
        metrics[`${name}CpuUs`] = ((cpuMs(pid) - cpuBefore) * 1000) / latencies.length;
        metrics[`${name}MedianMs`] = percentile(latencies, 0.5);
        metrics[`${name}P99Ms`] = percentile(latencies, 0.99);
    }
    return { ...metrics, ...memoryKiB(pid, "loaded") };
}

function measure(pid: number, port: number, arrivals: Map<string, Array<number>>) {
    if (mode === "http") {
        return measureHttp(pid, `http://127.0.0.1:${port}`);
    }
    return mode === "startup" ? measureStartup(pid) : measureScheduler(pid, arrivals);
}

async function run(binary: string): Promise<Metrics> {
    const arrivals = new Map<string, Array<number>>();
    const target = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            const { pathname } = new URL(request.url);
            const times = arrivals.get(pathname) ?? [];
            times.push(performance.now());
            arrivals.set(pathname, times);
            return new Response("ok");
        },
    });
    const cwd = mkdtempSync(join(tmpdir(), "compiled-pairs-"));
    prepareDatabase(join(cwd, "kuma.db"), `http://127.0.0.1:${target.port}`);
    const port = freePort();
    const start = performance.now();
    const child = Bun.spawn([binary, "--host=127.0.0.1", `--port=${port}`, `--data-dir=${cwd}`], {
        cwd,
        env: { ...process.env, BROWSER: "true" },
        stdout: "ignore",
        stderr: "inherit",
    });
    try {
        await waitUntilReady(`http://127.0.0.1:${port}/`, child);
        const readyMs = performance.now() - start;
        const metrics = await measure(child.pid, port, arrivals);
        return { bytes: statSync(binary).size, readyMs, ...metrics };
    } finally {
        child.kill("SIGKILL");
        await child.exited;
        await target.stop(true);
        rmSync(cwd, { recursive: true, force: true });
    }
}

// Round -1 warms the filesystem cache and is dropped by the summary. Startups and http runs go one at a time.
// Scheduler runs share the same minute, so that load from other processes hits every variant alike.
for (let round = -1; round < Number(values.rounds); round++) {
    const shift = (round + 1) % variants.length;
    const rotated = [...variants.slice(shift), ...variants.slice(0, shift)];
    const order = round % 2 === 0 ? rotated : rotated.reverse();
    const report = async ({ label, binary }: (typeof variants)[number]) => {
        const load1 = loadavg()[0];
        console.log(JSON.stringify({ mode, round, label, load1, ...(await run(binary)) }));
    };
    if (mode === "scheduler") {
        await Promise.all(order.map(report));
    } else {
        for (const variant of order) {
            await report(variant);
        }
    }
}
