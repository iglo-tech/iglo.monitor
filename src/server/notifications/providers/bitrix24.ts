import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN } from "@/constants";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ bitrix24WebhookURL: anySetting, bitrix24UserID: anySetting });

/** The service answers `false` in place of the ID, for example for a user who is not active. */
const isRefused = Schema.is(Schema.Struct({ result: Schema.Literal(false) }));

export default defineProvider(
    "Bitrix24",
    Settings,
    Effect.fnUntraced(function* (settings, { text, heartbeat }) {
        const http = yield* OutgoingHttp;
        const response = yield* http.get(`${String(settings.bitrix24WebhookURL)}/im.notify.system.add.json`, {
            params: {
                user_id: settings.bitrix24UserID,
                message: "[B]iglo.monitor[/B]",
                "ATTACH[COLOR]": heartbeat?.status === DOWN ? "#b73419" : "#67b518",
                "ATTACH[BLOCKS][0][MESSAGE]": text,
            },
        });
        const answer = answerOf(response);
        if (isRefused(answer)) {
            return yield* failWith("Bitrix24 did not create the notification", answer);
        }
        return "Sent Successfully.";
    })
);
