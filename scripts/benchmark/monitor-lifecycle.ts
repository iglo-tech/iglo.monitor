// Linux only. Times starts, pauses and the shutdown of a server with 200 monitors, and prints one JSON line.
// Usage: IGLO_MONITOR_BINARY=/path/to/binary bun scripts/benchmark/monitor-lifecycle.ts <label>
// Alternate the binaries over several rounds, and run the baseline a second time under another label as a control.
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import { ContractServer, number, record } from "@/../test/integration-test/contracts/harness";
import { monitorPayload } from "@/../test/integration-test/contracts/payloads";

const MONITORS = 200;

const { server, client } = await ContractServer.startWithAdmin();
server.outbound.respond = () => new Response("ok");
const serverID = (await Bun.$`pgrep -P ${process.pid}`.text()).trim().split("\n")[0];
const tickMs = 1000 / Number((await Bun.$`getconf CLK_TCK`.text()).trim());
const results: Record<string, number> = {};

function cpuMs() {
    const fields = readFileSync(`/proc/${serverID}/stat`, "utf8").split(") ")[1].split(" ");
    return (Number(fields[11]) + Number(fields[12])) * tickMs;
}

async function measure(name: string, work: () => Promise<void>) {
    const cpu = cpuMs();
    const start = performance.now();
    await work();
    results[`${name}Ms`] = Math.round(performance.now() - start);
    results[`${name}CpuMs`] = cpuMs() - cpu;
}

const values = { url: "http://target.test/", interval: 3600, active: false };
const first = number(record(await client.request("add", monitorPayload(values))).monitorID);
const database = new Database(server.databasePath);
database.run("PRAGMA busy_timeout = 5000");
const columns = database
    .query<{ name: string }, []>("SELECT name FROM pragma_table_info('monitor') WHERE name <> 'id'")
    .all()
    .map(({ name }) => `"${name}"`)
    .join(", ");
for (let count = 1; count < MONITORS; count++) {
    database.run(`INSERT INTO monitor (${columns}) SELECT ${columns} FROM monitor WHERE id = ${first}`);
}
const ids = database
    .query<{ id: number }, []>("SELECT id FROM monitor")
    .all()
    .map(({ id }) => id);
const storedChecks = database.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM heartbeat");

async function request(event: string) {
    await Promise.all(ids.map((id) => client.request(event, id)));
}

async function resume(checksBefore: number) {
    await request("resumeMonitor");
    while ((storedChecks.get()?.count ?? 0) < checksBefore + MONITORS) {
        await Bun.sleep(5);
    }
}

await measure("firstResume", () => resume(0));
await measure("pause", () => request("pauseMonitor"));
await measure("secondResume", () => resume(MONITORS));
database.close();
const start = performance.now();
await server.restart(() => {
    results.shutdownMs = Math.round(performance.now() - start);
});
console.log(JSON.stringify({ label: process.argv[2], load: loadavg()[0], ...results }));
await server.dispose();
process.exit(0);
