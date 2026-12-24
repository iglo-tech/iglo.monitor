import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ baleBotToken: anySetting, baleChatID: anySetting });

const isRefused = Schema.is(Schema.Struct({ ok: Schema.Literal(false) }));

export default defineProvider(
    "bale",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const response = yield* http.post(
            `https://tapi.bale.ai/bot${String(settings.baleBotToken)}/sendMessage`,
            { chat_id: settings.baleChatID, text },
            { headers: { "content-type": "application/json" } }
        );
        const answer = answerOf(response);
        if (isRefused(answer)) {
            return yield* failWith("Bale did not accept the message", answer);
        }
        return "Sent Successfully.";
    })
);
