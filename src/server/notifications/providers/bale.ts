import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ baleBotToken: anySetting, baleChatID: anySetting });

export default defineProvider(
    "bale",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        yield* http.post(
            `https://tapi.bale.ai/bot${String(settings.baleBotToken)}/sendMessage`,
            { chat_id: settings.baleChatID, text },
            { headers: { "content-type": "application/json" } }
        );
        return "Sent Successfully.";
    })
);
