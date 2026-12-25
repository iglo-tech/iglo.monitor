import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { failWithNumber } from "@/server/notifications/delivery-failed";
import { addressOf } from "@/server/notifications/message";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ sevenioReceiver: anySetting, sevenioSender: anySetting, sevenioApiKey: anySetting });

const readSuccess = Schema.decodeUnknownOption(Schema.Struct({ success: Schema.Unknown }));

/**
 * The return code of the gateway, which answers with status 200 also if it refuses a message. It is in `success`, or is
 * the whole answer in the old format. An answer without one has none.
 */
function returnCodeOf(data: unknown) {
    const answer = Option.getOrUndefined(readSuccess(data));
    const code = answer ? answer.success : data;
    return typeof code === "number" || (typeof code === "string" && /^\d{3,6}$/.test(code)) ? Number(code) : undefined;
}

/** Alerts have a text of their own. */
function textOf({ text, monitor, heartbeat }: Message) {
    if (!heartbeat) {
        return text;
    }
    const address = addressOf(monitor);
    const about = `Your service ${monitor?.name} ${address === "" ? "" : `(${address}) `}`;
    const at = `at ${heartbeat.localDateTime} (${heartbeat.timezone}).`;
    if (heartbeat.status === DOWN) {
        return `${about}went down ${at} Error: ${heartbeat.msg}`;
    }
    return heartbeat.status === UP ? `${about}went back up ${at}` : text;
}

export default defineProvider(
    "SevenIO",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const response = yield* http.post(
            "https://gateway.seven.io/api/sms",
            {
                to: settings.sevenioReceiver,
                from: settings.sevenioSender || "iglo.monitor",
                text: textOf(message),
            },
            { headers: { "Content-Type": "application/json", "X-API-Key": String(settings.sevenioApiKey) } }
        );
        // 100 is the only code of an accepted message.
        const code = returnCodeOf(answerOf(response));
        if (code !== undefined && code !== 100) {
            return yield* failWithNumber("SevenIO did not accept the message. Return code ", code, ".");
        }
        return "Sent Successfully.";
    })
);
