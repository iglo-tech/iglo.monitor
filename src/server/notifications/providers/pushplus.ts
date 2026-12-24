import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { statusTitle } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { answerOf, anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ pushPlusSendKey: anySetting });

const isAccepted = Schema.is(Schema.Struct({ code: Schema.Literal(200) }));

export default defineProvider(
    "PushPlus",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const response = yield* http.post(
            "https://www.pushplus.plus/send",
            {
                token: settings.pushPlusSendKey,
                title: statusTitle(message),
                content: message.text,
                template: "html",
            },
            { headers: { "Content-Type": "application/json" } }
        );
        const answer = answerOf(response);
        if (!isAccepted(answer)) {
            return yield* failWith("PushPlus did not accept the message", answer);
        }
        return "Sent Successfully.";
    })
);
