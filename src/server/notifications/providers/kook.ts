import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ kookBotToken: anySetting, kookGuildID: anySetting });

export default defineProvider(
    "Kook",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        yield* http.post(
            "https://www.kookapp.cn/api/v3/message/create",
            { target_id: settings.kookGuildID, content: text },
            { headers: { Authorization: `Bot ${String(settings.kookBotToken)}`, "Content-Type": "application/json" } }
        );
        return "Sent Successfully.";
    })
);
