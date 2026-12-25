import { failDelivery } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    smscTranslit: anySetting,
    smscLogin: anySetting,
    smscPassword: anySetting,
    smscToNumber: anySetting,
    smscSenderName: anySetting,
});

const readAnswer = Schema.decodeUnknownOption(
    Schema.Struct({
        id: Schema.optional(Schema.Unknown),
        error: Schema.optional(Schema.Unknown),
        error_code: Schema.optional(Schema.Unknown),
    })
);

export default defineProvider(
    "smsc",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        // The values are not encoded, as they always were sent.
        const query = [
            "fmt=3",
            `translit=${String(settings.smscTranslit)}`,
            `login=${String(settings.smscLogin)}`,
            `psw=${String(settings.smscPassword)}`,
            `phones=${String(settings.smscToNumber)}`,
            `mes=${encodeURIComponent(text.replaceAll(/\P{ASCII}/gu, ""))}`,
        ];
        if (settings.smscSenderName !== "") {
            query.push(`sender=${String(settings.smscSenderName)}`);
        }
        const { data } = yield* http.get(`https://smsc.kz/sys/send.php?${query.join("&")}`, {
            headers: { "Content-Type": "application/json", Accept: "text/json" },
        });
        const answer = Option.getOrUndefined(readAnswer(data));
        // Some refusals have the ID of a message too.
        if (answer?.id === undefined || answer.error_code !== undefined) {
            return yield* failDelivery(
                `Something gone wrong. Api returned code ${String(answer?.error_code)}: ${String(answer?.error)}`
            );
        }
        return "Sent Successfully.";
    })
);
