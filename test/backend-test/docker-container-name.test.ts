import path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { checksOf } from "@/../test/monitor-checks";
import { loadMonitor } from "@/../test/monitors";
import { DOWN, UP } from "@/constants";
import httpClient from "@/server/http-client";
import { DockerHostRepository } from "@/server/repositories/docker-hosts";

const reached = [
    ["fixture", "fixture"],
    ["my_web.app-1", "my_web.app-1"],
    ["0123456789abcdef".repeat(4), "0123456789abcdef".repeat(4)],
    ["a", "a"],
    ["/web", "web"],
] as const;
const refused = [
    "../info?",
    "../info#",
    String.raw`..\info?`,
    "web?x",
    "web#x",
    "web/x",
    "//web",
    "/",
    "%2e%2e/info?",
    "..%2finfo",
    "%2f",
    ".",
    "..",
    "",
    "web\n",
];

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
});

afterEach(() => handlers.dispose());

describe.each(["socket", "tcp"])("a Docker monitor over %s", (dockerType) => {
    async function check(container: string) {
        const { dataPaths, heartbeats, repositories, server, store } = handlers;
        const requests: Array<string> = [];
        const socketPath = path.join(path.dirname(dataPaths.sqlitePath), "docker.sock");
        const fetch = (request: Request) => {
            const url = new URL(request.url);
            requests.push(url.pathname + url.search);
            return Response.json({ State: { Running: true, Health: { Status: "healthy" } } });
        };
        using daemon =
            dockerType === "socket"
                ? Bun.serve({ unix: socketPath, fetch })
                : Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
        using httpRequest = spyOn(httpClient, "request");
        const dockerDaemon = dockerType === "socket" ? socketPath : `tcp://127.0.0.1:${daemon.port}`;
        const hostID = await repositories.runPromise(
            DockerHostRepository.use((hosts) => hosts.add({ name: "fixture", dockerType, dockerDaemon }, 1))
        );
        await store.exec(
            `INSERT INTO monitor (id, name, user_id, interval, type, docker_host, docker_container, timeout, maxretries)
             VALUES (1, 'container', 1, 60, 'docker', ?, ?, 5, 0)`,
            [hostID, container]
        );
        await checksOf(await loadMonitor(store, 1), { server, heartbeats })();
        return {
            beat: await heartbeats.latest(1),
            requests,
            timeouts: httpRequest.mock.calls.map(([options]) => options.timeout),
        };
    }

    test.each(reached)("reads the state of container %j", async (container, segment) => {
        const { beat, requests, timeouts } = await check(container);
        expect(beat).toMatchObject({ status: UP, msg: "healthy" });
        expect(requests).toEqual([`/containers/${segment}/json`]);
        expect(timeouts).toEqual([5000]);
    });

    test.each(refused)("sends no request for container %j", async (container) => {
        const { beat, requests } = await check(container);
        expect(beat).toMatchObject({ status: DOWN, msg: "Invalid Docker container name or ID" });
        expect(requests).toEqual([]);
    });
});

test("a stop of the monitor ends the request to the Docker daemon", async () => {
    const { heartbeats, repositories, server, store } = handlers;
    const asked = Promise.withResolvers<void>();
    const gone = Promise.withResolvers<void>();
    using daemon = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => {
            request.signal.addEventListener("abort", () => gone.resolve());
            asked.resolve();
            return new Promise<Response>(() => {});
        },
    });
    const hostID = await repositories.runPromise(
        DockerHostRepository.use((hosts) =>
            hosts.add({ name: "silent", dockerType: "tcp", dockerDaemon: `tcp://127.0.0.1:${daemon.port}` }, 1)
        )
    );
    await store.exec(
        `INSERT INTO monitor (id, name, user_id, interval, type, docker_host, docker_container, timeout, maxretries)
         VALUES (1, 'container', 1, 60, 'docker', ?, 'web', 30, 0)`,
        [hostID]
    );
    const stop = new AbortController();
    const check = checksOf(await loadMonitor(store, 1), {
        server,
        heartbeats,
        signal: stop.signal,
        isStopped: () => stop.signal.aborted,
    })();
    await asked.promise;
    stop.abort();
    await Promise.all([check, gone.promise]);
    expect(await heartbeats.latest(1)).toBeUndefined();
});
