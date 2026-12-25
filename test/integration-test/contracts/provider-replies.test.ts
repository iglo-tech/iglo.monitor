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

test("Brevo escapes the text in the email", async () => {
    const config = { ...httpProviders.get("Brevo")?.config, name: `<b>"A" & 'B'</b>` };
    server.outbound.respond = () => Response.json({}, { status: 201 });
    const before = server.outbound.requests.length;
    expect(await sendTest("Brevo", config)).toMatchObject({ ok: true });
    const [request] = server.outbound.requests.slice(before);
    expect(JSON.parse(request.body)).toMatchObject({
        htmlContent:
            "<html><head></head><body><p>&lt;b&gt;&quot;A&quot; &amp; &#x27;B&#x27;&lt;/b&gt; Testing</p></body></html>",
    });
});

test("360messenger sends the characters of the message as they are", async () => {
    const config = {
        ...httpProviders.get("Whatsapp360messenger")?.config,
        name: "$$ $& $` $'",
        Whatsapp360messengerUseTemplate: true,
        Whatsapp360messengerTemplate: "a {{ msg }} b",
    };
    server.outbound.respond = () => Response.json({});
    const before = server.outbound.requests.length;
    expect(await sendTest("Whatsapp360messenger", config)).toMatchObject({ ok: true });
    expect(JSON.parse(server.outbound.requests[before].body)).toMatchObject({ text: "a $$ $& $` $' Testing b" });
});

/** The recipient or the group of a request to 360messenger. */
function receiverOf(body: string) {
    const { phonenumber, groupId } = record(JSON.parse(body));
    return phonenumber ?? groupId;
}

test("360messenger sends to every recipient and group if one of them fails", async () => {
    const config = {
        ...httpProviders.get("Whatsapp360messenger")?.config,
        Whatsapp360messengerRecipient: "1,2",
        Whatsapp360messengerGroupIds: ["a", "b"],
    };
    for (const failing of ["1", "a"]) {
        server.outbound.respond = ({ body }) => Response.json({}, { status: receiverOf(body) === failing ? 500 : 200 });
        const before = server.outbound.requests.length;
        expect(await sendTest("Whatsapp360messenger", config)).toMatchObject({ ok: false });
        const receivers = server.outbound.requests.slice(before).map(({ body }) => receiverOf(body));
        expect(receivers).toHaveLength(4);
        expect(new Set(receivers)).toEqual(new Set(["1", "2", "a", "b"]));
    }
});

/** The reply to a test message if the service answers this text. */
function answerWith(name: string, text: string) {
    server.outbound.respond = () => new Response(text);
    return sendTest(name, httpProviders.get(name)?.config ?? {});
}

describe("SMSEagle API v1", () => {
    const names = ["old", "v1-contact", "v1-group", "v1-ring", "v1-tts", "v1-voice"].map((name) => `SMSEagle/${name}`);
    test.each(names)("%s is delivered only if the service confirms every message", async (name) => {
        for (const text of [
            "OK",
            "OK; ID=297",
            "OK; ID=297\r\n",
            "OK; ID=1\nOK; ID=2",
            "OK; ID=1<br>OK; ID=2",
            "OK; ID=1,2",
        ]) {
            expect([text, await answerWith(name, text)]).toEqual([text, { ok: true, msg: "Sent Successfully." }]);
        }
        for (const text of [
            "Invalid contact name – BROOK",
            "Invalid access token",
            "Wrong parameters",
            "NOT OK",
            "OKAY",
            "OK; ID=",
            "OK; ID=297\nID=",
            "OK; ID=297\nOK; ID=",
            "OK; ID=1,",
            "ID=297",
            "",
            "OK; ID=1\nInvalid contact name – BROOK",
            "Invalid contact name – BROOK\nOK; ID=1",
            "OK; ID=1, Invalid contact name – BROOK",
        ]) {
            const reply = await answerWith(name, text);
            expect([text, reply]).toMatchObject([
                text,
                { ok: false, msg: expect.stringContaining("SMSEagle API returned an error") },
            ]);
        }
    });

    test("shows the answer, or a fixed text if it has a setting in it", async () => {
        const token = "abc2007/xyz-secret2";
        const failed = "SMSEagle API returned an error";
        const hidden = `${failed}: The device's answer is hidden, because it contains a setting or is not a short text`;
        const unknownContact = `${failed}: The device does not know a contact`;
        const cases = [
            ["BROOK", "Invalid contact name – BROOK", `${failed}: Invalid contact name – BROOK`],
            ["BROOK", "Invalid contact name – brook", `${failed}: Invalid contact name – brook`],
            ["BROOK", "Invalid contact name – %42ROOK", `${failed}: Invalid contact name – %42ROOK`],
            ["Operations Team", "Invalid contact name – Operations Team", unknownContact],
            ["Operations Team", "Invalid contact name – operations%20team", unknownContact],
            ["Operations Team", "No contact Operations Team", hidden],
            // Without the name, the rest is too short for the check of private text.
            [
                "Operations Team",
                `Invalid contact name – Operations Team\nWrong parameters: ${token.slice(0, 9)}`,
                unknownContact,
            ],
            [
                "Operations Team",
                `Invalid contact name – Operations Team\nWrong parameters: ${token.slice(-9)}`,
                unknownContact,
            ],
            ["Operations Team", `Echo: Operations Team ${token.slice(0, 9)}`, hidden],
            ["2", `Echo: ${encodeURIComponent(token)}`, hidden],
            ["2", `Echo: ${encodeURIComponent(encodeURIComponent(token))}`, hidden],
            ["2", `Echo: ${Buffer.from(token).toString("base64")}`, hidden],
            ["2", `Wrong parameters: ${token}`, `${failed}: The device does not accept the parameters`],
            ["2", `Invalid contact name – ${token}`, unknownContact],
            ["2", `Invalid access token ${token.slice(0, 12)}`, `${failed}: The access token is wrong`],
            ["e,e,e,e,e,e,e,e,e,e,e,e,e,e,e,e", "Invalid eeee", `${failed}: Invalid eeee`],
            ["2", "OK; ID=1; queued", `${failed}: OK; ID=1; queued`],
            ["2", "Wrong parameters", `${failed}: Wrong parameters`],
            ["2", "x".repeat(600), hidden],
            ["2", "<html>Not found</html>", hidden],
            ["2", "", failed],
        ];
        const ownTexts = [
            failed,
            hidden,
            unknownContact,
            `${failed}: The access token is wrong`,
            `${failed}: The device does not accept the parameters`,
        ];
        for (const [smseagleRecipient, answer, message] of cases) {
            // The whole answer or a fixed text, never a part of the answer.
            expect([...ownTexts, `${failed}: ${answer}`]).toContain(message);
            server.outbound.respond = () => new Response(answer);
            const config = {
                ...httpProviders.get("SMSEagle/v1-contact")?.config,
                smseagleToken: token,
                smseagleRecipient,
            };
            expect([answer, await sendTest("SMSEagle", config)]).toEqual([answer, { ok: false, msg: message }]);
        }
    });
});

/** The request of a test message with these SMSEagle settings, without the start of its URL. */
async function requestOf(config: Fields) {
    server.outbound.respond = () => new Response("OK");
    server.outbound.requests.length = 0;
    expect(await sendTest("SMSEagle", config)).toEqual({ ok: true, msg: "Sent Successfully." });
    expect(server.outbound.requests).toHaveLength(1);
    return server.outbound.requests[0].url.replace("https://smseagle.test/http_api/", "");
}

describe("SMSEagle API v1 settings as the form stores them", () => {
    const formDefaults = {
        smseagleApiType: "smseagle-apiv1",
        smseagleMsgType: "smseagle-sms",
        smseagleRecipientType: "smseagle-to",
    };
    const connection = { smseagleUrl: "https://smseagle.test", smseagleToken: "token" };
    const number = { ...connection, ...formDefaults, smseagleRecipient: "100" };
    const group = { ...number, smseagleRecipientType: "smseagle-group", smseagleRecipient: "group" };
    const contact = { ...number, smseagleRecipientType: "smseagle-contact", smseagleRecipient: "contact" };
    const text = { smseaglePriority: 1, smseagleEncoding: true };
    const ring = { smseagleMsgType: "smseagle-ring" };
    const message = "message=Contract+Testing";

    test.each([
        [
            "a text to a number",
            { ...number, ...text },
            `send_sms?access_token=token&to=100&unicode=1&highpriority=1&${message}`,
        ],
        [
            "a text to a number without unicode",
            { ...number, smseaglePriority: 0 },
            `send_sms?access_token=token&to=100&unicode=0&highpriority=0&${message}`,
        ],
        [
            "a text to a group",
            { ...group, ...text },
            `send_togroup?access_token=token&groupname=group&unicode=1&highpriority=1&${message}`,
        ],
        [
            "a text to a contact",
            { ...contact, ...text },
            `send_tocontact?access_token=token&contactname=contact&unicode=1&highpriority=1&${message}`,
        ],
        ["a ring call", { ...number, ...ring }, "ring_call?access_token=token&to=100&duration=10"],
        [
            "a ring call that was a text before",
            { ...number, ...text, ...ring, smseagleDuration: 20 },
            "ring_call?access_token=token&to=100&duration=20",
        ],
        [
            "a spoken message",
            { ...number, smseagleMsgType: "smseagle-tts", smseagleDuration: 20 },
            `tts_call?access_token=token&to=100&duration=20&${message}`,
        ],
        [
            "a spoken message with a voice",
            { ...number, smseagleMsgType: "smseagle-tts-advanced", smseagleTtsModel: 3 },
            `tts_adv_call?access_token=token&to=100&duration=10&${message}&voice_id=3`,
        ],
        [
            "a text to a group that was a ring call before",
            { ...group, ...text, ...ring },
            `send_togroup?access_token=token&groupname=group&unicode=1&highpriority=1&${message}`,
        ],
        [
            "a text to a contact that was a ring call before",
            { ...contact, ...text, ...ring },
            `send_tocontact?access_token=token&contactname=contact&unicode=1&highpriority=1&${message}`,
        ],
    ])("%s", async (_name, config, request) => {
        expect(await requestOf(config)).toBe(request);
    });

    // The form fills in what an older version did not store.
    test.each(["old", "old-group", "old-contact", "v1-old", "v1-plain"])(
        "SMSEagle/%s sends the same before and after it is saved again",
        async (name) => {
            const config = httpProviders.get(`SMSEagle/${name}`)?.config ?? {};
            const before = await requestOf(config);
            expect(before).toMatch(
                /^send_\w+\?access_token=token&(to|groupname|contactname)=\w+&unicode=[01]&highpriority=[01]&message=/
            );
            expect(await requestOf({ ...formDefaults, ...config })).toBe(before);
        }
    );
});

test("SMSEagle does not send with an unknown API type", async () => {
    const config = { ...httpProviders.get("SMSEagle/old")?.config, smseagleApiType: "smseagle-apiv3" };
    server.outbound.requests.length = 0;
    expect(await sendTest("SMSEagle", config)).toEqual({ ok: false, msg: "The SMSEagle API type is unknown" });
    expect(server.outbound.requests).toEqual([]);
});

recorded.testNames();
