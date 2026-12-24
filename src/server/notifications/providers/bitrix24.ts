import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN } from "@/constants";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ bitrix24WebhookURL: anySetting, bitrix24UserID: anySetting });

export default defineProvider(
    "Bitrix24",
    Settings,
    Effect.fnUntraced(function* (settings, { text, heartbeat }) {
        const http = yield* OutgoingHttp;
        yield* http.get(`${String(settings.bitrix24WebhookURL)}/im.notify.system.add.json`, {
            params: {
                user_id: settings.bitrix24UserID,
                message: "[B]iglo.monitor[/B]",
                "ATTACH[COLOR]": heartbeat?.status === DOWN ? "#b73419" : "#67b518",
                "ATTACH[BLOCKS][0][MESSAGE]": text,
            },
        });
        return "Sent Successfully.";
    })
);
