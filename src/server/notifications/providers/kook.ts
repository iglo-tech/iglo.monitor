import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ kookBotToken: anySetting, kookGuildID: anySetting });

/** The service answers a refusal with status 200 and a code other than 0. */
const hasCode = Schema.is(Schema.Struct({ code: Schema.Number }));

export default defineProvider(
    "Kook",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const response = yield* http.post(
            "https://www.kookapp.cn/api/v3/message/create",
            { target_id: settings.kookGuildID, content: text },
            { headers: { Authorization: `Bot ${String(settings.kookBotToken)}`, "Content-Type": "application/json" } }
        );
        const answer = answerOf(response);
        if (hasCode(answer) && answer.code !== 0) {
            return yield* failWith("Kook did not accept the message", answer);
        }
        return "Sent Successfully.";
    })
);
