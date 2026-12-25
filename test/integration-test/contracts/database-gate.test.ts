import { expect, setDefaultTimeout, test } from "bun:test";
import { once } from "node:events";
import net from "node:net";
import { ContractServer, number, record, until } from "./harness";
import type { Fields } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

const REDIRECTS = 5;

// The server used to hang for good here, so every wait has a limit.
const answer = <T>(reply: Promise<T>) => Promise.race([reply, Bun.sleep(5000).then(() => "no answer" as const)]);

test.each(["clearStatistics", "clearHeartbeats"])(
    "%s works while a finished check waits to be stored",
    async (event) => {
        const { server, client } = await ContractServer.startWithAdmin();
        await server.during(async () => {
            const held = new Map<string, (response: Response) => void>();
            server.outbound.respond = ({ url }) => {
                const { promise, resolve } = Promise.withResolvers<Response>();
                held.set(new URL(url).pathname, resolve);
                return promise;
            };
            const release = async (path: string, response = new Response()) => {
                await until(() => held.has(path), `a request to ${path}`);
                held.get(path)?.(response);
                held.delete(path);
            };
            const add = async (path: string, values: Fields = {}) => {
                const reply = await client.request(
                    "add",
                    monitorPayload({ url: `http://target.test${path}`, interval: 3600, timeout: 30, ...values })
                );
                return number(record(reply).monitorID);
            };
            const id = await add("/check");
            await until(() => held.has("/check"), "the check");

            // The clear waits for this slow request, and holds back everything that comes after it.
            const hook = {
                name: "Hook",
                type: "webhook",
                webhookURL: "http://hook.test/hook",
                webhookContentType: "json",
            };
            const slow = client.request("testNotification", hook);
            await until(() => held.has("/hook"), "the notification");
            const cleared = client.request(event, ...(event === "clearHeartbeats" ? [id] : []));
            const isHeldBack = () =>
                fetch(server.url, { signal: AbortSignal.timeout(300) }).then(
                    () => false,
                    () => true
                );
            await until(isHeldBack, "the clear holds back other requests");

            // The check has its answer before the slow request goes on. The redirects take the server through more steps
            // than the check needs to get to the gate, however slow the machine is.
            await release("/check");
            for (let hop = 0; hop < REDIRECTS; hop++) {
                await release(
                    "/hook",
                    new Response(null, { status: 307, headers: { location: "http://hook.test/hook" } })
                );
            }
            await release("/hook");
            expect(await answer(slow)).toMatchObject({ ok: true });
            expect(await answer(cleared)).toEqual({ ok: true });
            expect(await answer(client.request("getSettings"))).toMatchObject({ ok: true });

            // The result of the stopped check is gone, and the monitor checks again.
            expect(server.query("SELECT * FROM heartbeat")).toEqual([]);
            await release("/check");
            await until(() => server.query("SELECT * FROM heartbeat").length === 1, "a new heartbeat");
        });
    }
);

test("a request that is still running when the server stops gets its reply", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const { promise: held, resolve: release } = Promise.withResolvers<Response>();
        server.outbound.respond = () => held;
        const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/hook", webhookContentType: "json" };
        const slow = client.request("testNotification", hook);
        await until(() => server.outbound.requests.length === 1, "the notification");

        const restarted = server.restart();
        await until(() => server.output().includes("Stopping all monitors"), "the stop");
        // Longer than everything else takes that the server stops.
        await Bun.sleep(3500);
        client.send("changePassword", {});
        release(new Response());

        expect(await slow).toMatchObject({ ok: true });
        await restarted;
        expect(server.output()).toContain("Graceful shutdown successful!");
        expect(server.output()).not.toContain("please report");
        // The open WebSocket does not hold up the stop.
        expect(server.output()).not.toContain("read their reply in time");
    });
});

test("a push that is still running when the server stops gets its reply", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const { promise: held, resolve: release } = Promise.withResolvers<Response>();
        server.outbound.respond = () => held;
        const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/hook", webhookContentType: "json" };
        const { id } = record(await client.request("addNotification", hook, null));
        const pushToken = "reply-at-stop";
        const values = { type: "push", pushToken, interval: 3600, notificationIDList: { [number(id)]: true } };
        expect(await client.request("add", monitorPayload(values))).toMatchObject({ ok: true });

        // It sends nothing, as a port check does, and does not hold up the stop.
        const silent = net.connect(Number(new URL(server.url).port), "127.0.0.1");
        await once(silent, "connect");
        const push = fetch(`${server.url}/api/push/${pushToken}?status=down&msg=late`);
        await until(() => server.outbound.requests.length === 1, "the alert");
        const restarted = server.restart();
        await until(() => server.output().includes("Stopping all monitors"), "the stop");
        // Longer than everything else takes that the server stops.
        await Bun.sleep(3500);
        release(new Response());

        const response = await push;
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true });
        await restarted;
        expect(server.query("SELECT msg FROM heartbeat WHERE msg = 'late'")).toHaveLength(1);
        silent.destroy();
        expect(server.output()).not.toContain("read their reply in time");
    });
});

test("a check that is still running when the server stops ends before the database is closed", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const { promise: held, resolve: release } = Promise.withResolvers<Response>();
        server.outbound.respond = () => held;
        const monitor = monitorPayload({ type: "http", url: "http://web.test/", interval: 3600, timeout: 60 });
        expect(await client.request("add", monitor)).toMatchObject({ ok: true });
        await until(() => server.outbound.requests.length === 1, "the check");

        const restarted = server.restart();
        await until(() => server.output().includes("Stopping all monitors"), "the stop");
        // Longer than everything else takes that the server stops.
        await Bun.sleep(3500);
        // Bug #503: the server waits for the answer instead of ending the check.
        expect(server.output()).not.toContain("Closing the database");
        // The server that starts again checks the monitor too, and gets no answer.
        server.outbound.respond = () => new Promise(() => {});
        release(new Response("ok"));

        await restarted;
        expect(server.output()).toContain("Graceful shutdown successful!");
        expect(server.query("SELECT * FROM heartbeat")).toEqual([]);
    });
});
