import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { statusTitle } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ pushPlusSendKey: anySetting });

export default defineProvider(
    "PushPlus",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        yield* http.post(
            "https://www.pushplus.plus/send",
            {
                token: settings.pushPlusSendKey,
                title: statusTitle(message),
                content: message.text,
                template: "html",
            },
            { headers: { "Content-Type": "application/json" } }
        );
        return "Sent Successfully.";
    })
);
