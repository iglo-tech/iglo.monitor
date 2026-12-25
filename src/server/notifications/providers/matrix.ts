import { randomBytes } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { renderTemplate } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    homeserverUrl: anySetting,
    internalRoomId: anySetting,
    accessToken: anySetting,
    matrixUseTemplate: anySetting,
    matrixTemplate: anySetting,
});

export default defineProvider(
    "matrix",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const room = encodeURIComponent(String(settings.internalRoomId));
        const transaction = encodeURIComponent(randomBytes(20).toString("base64").slice(0, 20));
        const body = settings.matrixUseTemplate
            ? yield* renderTemplate(String(settings.matrixTemplate), message)
            : message.text;
        yield* http.put(
            `${String(settings.homeserverUrl)}/_matrix/client/r0/rooms/${room}/send/m.room.message/${transaction}`,
            { msgtype: "m.text", body },
            { headers: { Authorization: `Bearer ${String(settings.accessToken)}` } }
        );
        return "Sent Successfully.";
    })
);
