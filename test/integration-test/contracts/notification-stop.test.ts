import { expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record, until } from "./harness";
import type { Client, Json } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/hook", webhookContentType: "json" };

/** Stops the server while a message is on its way. The service refuses the message after the stop has begun. */
async function refuseDuringStop(
    begin: (server: ContractServer, client: Client) => Promise<Json>,
    checkResult: (server: ContractServer, result: Promise<Json>) => Promise<void>
) {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const { promise: held, resolve: release } = Promise.withResolvers<Response>();
        const messages = () => server.outbound.requests.filter(({ url }) => url === hook.webhookURL);
        server.outbound.respond = ({ url }) => (url === hook.webhookURL ? held : new Response("", { status: 503 }));
        const result = begin(server, client);
        await until(() => messages().length === 1, "the message");

        const restarted = server.restart();
        await until(() => server.output().includes("Stopping all monitors"), "the stop");
        // Longer than everything else takes that the server stops.
        await Bun.sleep(3500);
        expect(server.output()).not.toContain("Closing the database");
        release(new Response("no credit", { status: 402 }));

        await checkResult(server, result);
        await restarted;
        expect(messages()).toHaveLength(1);
        expect(server.output()).toContain("Graceful shutdown successful!");
        expect(server.output()).not.toContain("given up");
    });
}

test.concurrent("a test message that is refused during a stop is reported as not delivered", () =>
    refuseDuringStop(
        (_server, client) => client.request("testNotification", hook),
        async (_server, result) => {
            expect(await result).toEqual({ ok: false, msg: expect.stringMatching(/HTTP 402 .*: no credit$/) });
        }
    ));

test.concurrent("an alert of a check that is refused during a stop is logged, and the check is stored", () =>
    refuseDuringStop(
        async (_server, client) => {
            const { id } = record(await client.request("addNotification", hook, null));
            const values = { type: "http", url: "http://web.test/", notificationIDList: { [number(id)]: true } };
            return client.request("add", monitorPayload({ ...values, interval: 3600, maxretries: 0 }));
        },
        async (server) => {
            await until(() => server.output().includes("no credit"), "the reason in the log");
            expect(server.output()).toContain("Cannot send notification to Hook");
            await until(() => server.output().includes("Graceful shutdown successful!"), "the end");
            expect(server.query("SELECT status FROM heartbeat")).toEqual([{ status: 0 }]);
        }
    ));
