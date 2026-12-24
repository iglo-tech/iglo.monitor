import { expect, setDefaultTimeout, test } from "bun:test";
import path from "node:path";
import { ContractServer, record } from "@/../test/integration-test/contracts/harness";

setDefaultTimeout(60_000);

// It waits for minutes between the attempts, so this needs a preload, which a compiled binary cannot load.
test.concurrent.each([
    { retries: 3, refusals: 99, isDelivered: false, attempts: 3 },
    { retries: 3, refusals: 2, isDelivered: true, attempts: 3 },
    { retries: 99, refusals: 99, isDelivered: false, attempts: 10 },
])("Google Chat with $retries attempts makes $attempts if it refuses $refusals", async (example) => {
    const { server, client } = await ContractServer.startWithAdmin({
        env: { BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-short-waits.ts")}` },
    });
    await server.during(async () => {
        const { requests } = server.outbound;
        server.outbound.respond = () =>
            requests.length > example.refusals ? Response.json({}) : new Response("", { status: 429 });
        const reply = await client.request("testNotification", {
            name: "Contract",
            type: "GoogleChat",
            googleChatWebhookURL: "https://googlechat.test/hook",
            googleChatMaxRetries: example.retries,
        });
        expect({ isDelivered: record(reply).ok, attempts: requests.length }).toEqual({
            isDelivered: example.isDelivered,
            attempts: example.attempts,
        });
    });
});
