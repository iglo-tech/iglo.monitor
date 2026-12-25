import { createHmac, randomBytes } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { failWithNumber } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    host: anySetting,
    conversationToken: anySetting,
    botSecret: Schema.String,
    sendSilentUp: anySetting,
    sendSilentDown: anySetting,
});

/** https://nextcloud-talk.readthedocs.io/en/latest/bots/#sending-a-chat-message */
export default defineProvider(
    "nextcloudtalk",
    Settings,
    Effect.fnUntraced(function* (settings, { text, heartbeat }) {
        const http = yield* OutgoingHttp;
        const random = randomBytes(64).toString("hex").slice(0, 64);
        const { status } = yield* http.post(
            `${String(settings.host)}/ocs/v2.php/apps/spreed/api/v1/bot/${String(settings.conversationToken)}/message`,
            {
                message: text,
                silent:
                    (heartbeat?.status === UP && settings.sendSilentUp) ||
                    (heartbeat?.status === DOWN && settings.sendSilentDown),
            },
            {
                headers: {
                    "X-Nextcloud-Talk-Bot-Random": random,
                    "X-Nextcloud-Talk-Bot-Signature": createHmac("sha256", settings.botSecret)
                        .update(`${random}${text}`)
                        .digest("hex"),
                    "OCS-APIRequest": "true",
                },
            }
        );
        return status === 201 ? "Sent Successfully." : yield* failWithNumber("Nextcloud Talk Error ", status, "");
    })
);
