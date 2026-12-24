import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { DOWN, UP } from "@/constants";
import Monitor from "@/server/model/monitor";
import { usesDockerTls } from "@/util/docker-url";

const fixtures = path.join(import.meta.dirname, "../integration-test/contracts/fixtures");
const certificate = fs.readFileSync(path.join(fixtures, "stub.crt"), "utf8");
const key = fs.readFileSync(path.join(fixtures, "stub.key"), "utf8");

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let requests: number;
let daemon: Bun.Server<undefined> | undefined;

/** A Docker daemon with a certificate that no authority has signed. */
function startDaemon(options: Bun.TLSOptions = {}) {
    daemon = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { cert: certificate, key, ...options },
        fetch() {
            requests++;
            return Response.json({ State: { Running: true, Health: { Status: "healthy" } } });
        },
    });
    return `https://127.0.0.1:${daemon.port}`;
}

async function check(address: string, ignoreTls: boolean) {
    const { heartbeatData, server, store } = handlers;
    await store.exec(
        "INSERT INTO docker_host (id, user_id, name, docker_type, docker_daemon) VALUES (1, 1, 'd', 'tcp', ?)",
        [address]
    );
    await store.exec(
        `INSERT INTO monitor (id, name, user_id, type, docker_host, docker_container, timeout, ignore_tls)
         VALUES (1, 'container', 1, 'docker', 1, 'web', 5, ?)`,
        [Number(ignoreTls)]
    );
    const monitor = Object.assign(new Monitor(), await store.load("monitor", 1));
    await monitor.start(server.io, heartbeatData, server);
    await monitor.activeHeartbeat;
    await monitor.stop();
    return store.getRow("SELECT status, msg FROM heartbeat");
}

beforeEach(async () => {
    handlers = await createSocketHandlers();
    requests = 0;
});

afterEach(async () => {
    await daemon?.stop(true);
    await handlers.dispose();
});

test("a certificate that does not verify is refused", async () => {
    expect(await check(startDaemon(), false)).toMatchObject({
        status: DOWN,
        msg: expect.stringMatching(/certificate/iu),
    });
    expect(requests).toBe(0);
});

test("an address with a space in front of it uses TLS too", async () => {
    const address = ` ${startDaemon()}`;
    expect(await check(address, true)).toEqual({ status: UP, msg: "healthy" });
    expect(
        usesDockerTls({ type: "docker", docker_host: 1 }, [{ id: 1, dockerType: "tcp", dockerDaemon: address }])
    ).toBe(true);
});

test("a monitor that ignores TLS errors accepts it", async () => {
    expect(await check(startDaemon(), true)).toEqual({ status: UP, msg: "healthy" });
    expect(requests).toBe(1);
});

test("a daemon that asks for a client certificate refuses a monitor without one", async () => {
    const address = startDaemon({ ca: certificate, requestCert: true, rejectUnauthorized: true });
    expect(await check(address, true)).toMatchObject({ status: DOWN });
    expect(requests).toBe(0);
});

test("a monitor that ignores TLS errors still sends the client certificate of the host", async () => {
    const address = startDaemon({ ca: certificate, requestCert: true, rejectUnauthorized: true });
    const directory = path.join(handlers.dataPaths.dockerTlsDir, "127.0.0.1");
    fs.mkdirSync(directory, { recursive: true });
    for (const [name, content] of [
        ["ca.pem", certificate],
        ["cert.pem", certificate],
        ["key.pem", key],
    ]) {
        fs.writeFileSync(path.join(directory, name), content);
    }
    expect(await check(address, true)).toEqual({ status: UP, msg: "healthy" });
});
