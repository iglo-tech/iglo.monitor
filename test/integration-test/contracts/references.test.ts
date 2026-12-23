import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let admin: Client;
let other: Client;

const refused = (msg: string) => ({ ok: false, msg });
const docker = (host: unknown, values: Fields = {}) =>
    monitorPayload({ type: "docker", docker_container: "web", docker_host: number(host), interval: 3600, ...values });

async function addHost(client: Client, name: string) {
    const host = { name, dockerType: "tcp", dockerDaemon: `tcp://${name}.test:2375` };
    return number(record(await client.request("addDockerHost", host, null)).id);
}

async function add(client: Client, values: Fields) {
    const reply = record(await client.request("add", values));
    expect(reply).toMatchObject({ ok: true });
    return number(reply.monitorID);
}

/** Changes rows the way an old version may have left them, without foreign key checks. */
function write(sql: string, ...params: Array<string | number | null>) {
    const database = new Database(server.databasePath, { strict: true });
    database.run(sql, params);
    database.close();
}

const lastBeat = (id: number) =>
    server.query("SELECT status, msg FROM heartbeat WHERE monitor_id = ? ORDER BY id DESC LIMIT 1", id)[0];
const contacted = (host: string) => server.outbound.requests.filter(({ url }) => url.includes(`//${host}.test`));

beforeAll(async () => {
    ({ server, client: admin } = await ContractServer.startWithAdmin());
    server.outbound.respond = () => Response.json({ State: { Running: true, Health: { Status: "healthy" } } });
    other = await server.connectOtherAccount();
});

afterAll(() => server?.dispose());

test("a monitor cannot be saved with a Docker host of another account", async () => {
    const adminHost = await addHost(admin, "saved-admin");
    const own = await add(other, docker(await addHost(other, "saved-other")));
    const stored = server.dump();
    for (const host of [adminHost, String(adminHost)]) {
        const values = { ...docker(adminHost), docker_host: host };
        expect(await other.request("add", values)).toEqual(refused("docker host not found"));
        expect(await other.request("editMonitor", { ...values, id: own })).toEqual(refused("docker host not found"));
        const push = { ...values, type: "push", pushToken: "unused" };
        expect(await other.request("add", push)).toEqual(refused("docker host not found"));
    }
    expect(server.query("SELECT * FROM monitor")).toEqual(stored.monitor);
    expect(contacted("saved-admin")).toEqual([]);
    expect(contacted("saved-other")).toHaveLength(1);
});

test("a stored monitor uses a Docker host unless the host belongs to another account", async () => {
    const hosts = {
        shared: await addHost(admin, "stored-admin"),
        ownerless: await addHost(admin, "stored-ownerless"),
    };
    const foreign = await add(other, docker(await addHost(other, "stored-other")));
    const own = await add(admin, docker(hosts.shared));
    const onOwnerlessHost = await add(admin, docker(hosts.ownerless));
    const ownerless = await add(admin, docker(hosts.shared));
    const missingOwner = await add(admin, docker(hosts.shared));
    await until(() => contacted("stored-admin").length === 3, "the first checks");

    await server.restart(() => {
        write("UPDATE monitor SET docker_host = ? WHERE id = ?", hosts.shared, foreign);
        write("UPDATE docker_host SET user_id = 999 WHERE id = ?", hosts.ownerless);
        write("UPDATE monitor SET user_id = NULL WHERE id = ?", ownerless);
        write("UPDATE monitor SET user_id = 999 WHERE id = ?", missingOwner);
        write("DELETE FROM heartbeat");
        server.outbound.requests.length = 0;
    });
    const healthy = { status: 1, msg: "healthy" };
    const monitors = [foreign, own, onOwnerlessHost, ownerless, missingOwner];
    await until(() => monitors.every((id) => lastBeat(id)), "a heartbeat of every monitor");
    expect(monitors.map((id) => lastBeat(id))).toEqual([
        { status: 0, msg: "Failed to load docker host config" },
        healthy,
        healthy,
        healthy,
        healthy,
    ]);
    expect(contacted("stored-admin")).toHaveLength(3);

    admin = await server.connect();
    await admin.login();
    for (const [id, host] of [
        [own, hosts.shared],
        [onOwnerlessHost, hosts.ownerless],
    ]) {
        const { monitor } = record(await admin.request("getMonitor", id));
        const edited = { ...record(monitor), name: "Edited" };
        expect(await admin.request("editMonitor", edited)).toMatchObject({ ok: true });
        await add(admin, docker(host));
    }
});
