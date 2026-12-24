import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { failDelivery, failWith, failWithAnswer } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, failWrongType } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    smseagleApiType: anySetting,
    smseagleRecipientType: anySetting,
    smseagleUrl: anySetting,
    smseagleToken: anySetting,
    smseagleRecipient: anySetting,
    smseagleRecipientContact: anySetting,
    smseagleRecipientGroup: anySetting,
    smseagleRecipientTo: anySetting,
    smseagleMsgType: anySetting,
    smseagleTtsModel: anySetting,
    smseagleDuration: anySetting,
    smseagleEncoding: anySetting,
    smseaglePriority: anySetting,
});
type Settings = typeof Settings.Type;

/**
 * What API v1 answers to a text message ("OK; ID=297") or a call ("OK"). The documentation does not show the answer for
 * several recipients, so there can be several of these with any separator, but nothing else, such as one that failed or
 * is not complete.
 */
const CONFIRMED = /^(?:(?:[\s;,]|<br ?\/?>)*OK(?:; ?ID=\d+(?:, ?\d+)*)?)+(?:\s|<br ?\/?>)*$/;

/** How the documented errors of API v1 start, and our own text for each. */
function refusalOf(start: string) {
    if (start.startsWith("Invalid login or password")) {
        return "SMSEagle API returned an error: The login or the password is wrong";
    }
    if (start.startsWith("Invalid access token")) {
        return "SMSEagle API returned an error: The access token is wrong";
    }
    if (start.startsWith("Invalid contact name")) {
        return "SMSEagle API returned an error: The device does not know a contact";
    }
    if (start.startsWith("Wrong parameters")) {
        return "SMSEagle API returned an error: The device does not accept the parameters";
    }
    if (start.startsWith("Wrong or missing >>to<< parameter")) {
        return "SMSEagle API returned an error: The device does not accept the recipient";
    }
    if (start.startsWith("Wrong or missing >>duration<< parameter")) {
        return "SMSEagle API returned an error: The device does not accept the duration";
    }
    if (start.startsWith("This modem doesn")) {
        return "SMSEagle API returned an error: The modem does not support voice calls";
    }
    if (start.startsWith("Modem not recognized")) {
        return "SMSEagle API returned an error: The device does not know the modem";
    }
    return "SMSEagle API returned an error: The device's answer is hidden, because it contains a setting or is not a short text";
}

/** The path and the parameter of the recipient in API v1, and the settings of a call. */
function targetOf(settings: Settings) {
    // The default of the form.
    const recipient = settings.smseagleRecipientType || "smseagle-to";
    if (recipient === "smseagle-contact") {
        return { method: "/send_tocontact", parameter: "contactname" };
    }
    if (recipient === "smseagle-group") {
        return { method: "/send_togroup", parameter: "groupname" };
    }
    if (recipient !== "smseagle-to") {
        return { method: undefined, parameter: undefined };
    }
    const duration = settings.smseagleDuration ?? 10;
    switch (settings.smseagleMsgType) {
        case "smseagle-ring":
            return { method: "/ring_call", parameter: "to", duration };
        case "smseagle-tts":
            return { method: "/tts_call", parameter: "to", duration };
        case "smseagle-tts-advanced":
            return { method: "/tts_adv_call", parameter: "to", duration, voiceId: settings.smseagleTtsModel || 1 };
        default:
            return { method: "/send_sms", parameter: "to" };
    }
}

const sendWithV1 = Effect.fnUntraced(function* (settings: Settings, text: string) {
    const http = yield* OutgoingHttp;
    const { method, parameter, duration, voiceId } = targetOf(settings);
    const url = yield* Effect.try(() => new URL(`${String(settings.smseagleUrl)}/http_api${String(method)}`)).pipe(
        Effect.catch(({ cause }) => failDelivery(cause))
    );
    url.searchParams.append("access_token", String(settings.smseagleToken));
    url.searchParams.append(String(parameter), String(settings.smseagleRecipient));
    // Only calls have a duration. A recipient of an unknown type has none either, and no path.
    if (duration === undefined) {
        url.searchParams.append("unicode", settings.smseagleEncoding ? "1" : "0");
        url.searchParams.append("highpriority", String(settings.smseaglePriority ?? "0"));
    } else {
        url.searchParams.append("duration", String(duration));
    }
    // Not the message type: the form keeps a hidden one for a group or a contact, which always get a text.
    if (method !== "/ring_call") {
        url.searchParams.append("message", text);
    }
    if (voiceId) {
        url.searchParams.append("voice_id", String(voiceId));
    }

    const { data } = yield* http.get(url.toString(), {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    if (typeof data !== "string" || !CONFIRMED.test(data)) {
        const start = String(data ?? "").trimStart();
        if (start === "") {
            return yield* failWith("SMSEagle API returned an error", data);
        }
        return yield* failWithAnswer("SMSEagle API returned an error", data, refusalOf(start));
    }
    return "Sent Successfully.";
});

/** A list of recipients, as text with commas. */
const listSetting = (value: unknown) =>
    typeof value === "string" ? Effect.succeed(value.split(",")) : failWrongType();

const readResults = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));
const isQueued = Schema.is(Schema.Struct({ status: Schema.Literal("queued") }));

/** Calls have a duration, and each kind its own path. */
function messageOf(settings: Settings) {
    const type = settings.smseagleMsgType;
    if (type === "smseagle-sms") {
        return { endpoint: "/messages/sms", call: {} };
    }
    const call = { duration: settings.smseagleDuration ?? 10 };
    switch (type) {
        case "smseagle-ring":
            return { endpoint: "/calls/ring", call };
        case "smseagle-tts":
            return { endpoint: "/calls/tts", call };
        case "smseagle-tts-advanced":
            return { endpoint: "/calls/tts_advanced", call: { ...call, voice_id: settings.smseagleTtsModel ?? 1 } };
        default:
            return { endpoint: "/messages/sms", call };
    }
}

const sendWithV2 = Effect.fnUntraced(function* (settings: Settings, text: string) {
    const http = yield* OutgoingHttp;
    const contacts = settings.smseagleRecipientContact
        ? (yield* listSetting(settings.smseagleRecipientContact)).map(Number)
        : undefined;
    const groups = settings.smseagleRecipientGroup
        ? (yield* listSetting(settings.smseagleRecipientGroup)).map(Number)
        : undefined;
    const to = settings.smseagleRecipientTo ? yield* listSetting(settings.smseagleRecipientTo) : undefined;
    const { endpoint, call } = messageOf(settings);

    const response = yield* http.post(
        `${String(settings.smseagleUrl)}/api/v2${endpoint}`,
        {
            text,
            encoding: settings.smseagleEncoding ? "unicode" : "standard",
            priority: settings.smseaglePriority ?? 0,
            ...(contacts && { contacts }),
            ...(groups && { groups }),
            ...(to && { to }),
            ...call,
        },
        { headers: { "access-token": String(settings.smseagleToken), "Content-Type": "application/json" } }
    );
    const results = Option.getOrUndefined(readResults(response.data));
    // Not a list of results.
    if (results === undefined || results.includes(null)) {
        return yield* failWith("SMSEagle API returned an error", response.data);
    }
    const queued = results.filter((result) => isQueued(result)).length;
    if (response.status !== 200 || queued === 0) {
        if (results.length === 0) {
            return yield* failWith("SMSEagle API returned an empty response");
        }
        return yield* failWith("SMSEagle API returned an error", response.data);
    }
    return queued < results.length ? `Sent ${queued}/${results.length} Messages Successfully.` : "Sent Successfully.";
});

export default defineProvider(
    "SMSEagle",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        // Older versions had only API v1 and did not store the choice.
        const apiType = settings.smseagleApiType || "smseagle-apiv1";
        if (apiType === "smseagle-apiv1") {
            return yield* sendWithV1(settings, text);
        }
        if (apiType === "smseagle-apiv2") {
            return yield* sendWithV2(settings, text);
        }
        return yield* failWith("The SMSEagle API type is unknown");
    })
);
