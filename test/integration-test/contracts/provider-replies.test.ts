import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, record } from "./harness";
import type { Client, Fields } from "./harness";
import { defaultAnswer, notificationOf, recordings, withoutEngineError } from "./provider-recording";
import { failureAnswers, httpProviders } from "./providers";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

async function sendTest(name: string, config: Fields) {
    const reply = record(await client.request("testNotification", notificationOf(name, config)));
    return typeof reply.msg === "string" ? { ...reply, msg: withoutEngineError(reply.msg) } : reply;
}
const json = (body: string) => () => new Response(body, { headers: { "Content-Type": "application/json" } });

const recorded = recordings(import.meta.path);
const reply = "the reply to a test message";
const failure = "the reply after a failure that the provider recognizes";

describe(reply, () => {
    for (const [name, { config, answer }] of httpProviders) {
        // The settings that the form adds do not change how a provider reads an answer.
        if (name.endsWith("/form")) {
            continue;
        }
        recorded.test(reply, name, async () => {
            const answers = {
                delivered: answer ?? defaultAnswer,
                refused: () => new Response("refused by the service", { status: 403 }),
                created: () => Response.json({}, { status: 201 }),
                accepted: () => Response.json({}, { status: 202 }),
                "no content": () => new Response(null, { status: 204 }),
                "an empty body": json(""),
                "an empty object": json("{}"),
                "an empty list": json("[]"),
                "an empty text": () => new Response(""),
            };
            const replies: Fields = {};
            for (const [kind, respond] of Object.entries(answers)) {
                server.outbound.respond = respond;
                replies[kind] = await sendTest(name, config);
            }
            server.outbound.isReachable = false;
            replies["no answer"] = await sendTest(name, config);
            server.outbound.isReachable = true;
            return replies;
        });
    }
});

describe(failure, () => {
    for (const [index, [name, body]] of failureAnswers.entries()) {
        recorded.test(failure, `${name} ${index + 1}`, () => {
            server.outbound.respond =
                typeof body === "function"
                    ? body
                    : () => (typeof body === "string" ? new Response(body) : Response.json(body));
            return sendTest(name, httpProviders.get(name)?.config ?? {});
        });
    }
});

test("Grafana OnCall needs an address", async () => {
    expect(await sendTest("GrafanaOncall", { GrafanaOncallURL: "" })).toEqual({
        ok: false,
        msg: "GrafanaOncallURL cannot be empty",
    });
});

test("360messenger needs a recipient or a group", async () => {
    const config = httpProviders.get("Whatsapp360messenger")?.config;
    const empty = { ...config, Whatsapp360messengerRecipient: " ", Whatsapp360messengerGroupIds: [] };
    expect(await sendTest("Whatsapp360messenger", empty)).toEqual({
        ok: false,
        msg: "No recipient or group specified",
    });
});

test("SMSEagle does not send with an unknown API type", async () => {
    const config = { ...httpProviders.get("SMSEagle/old")?.config, smseagleApiType: "smseagle-apiv3" };
    server.outbound.requests.length = 0;
    expect(await sendTest("SMSEagle", config)).toEqual({ ok: false, msg: "The SMSEagle API type is unknown" });
    expect(server.outbound.requests).toEqual([]);
});

recorded.testNames();
