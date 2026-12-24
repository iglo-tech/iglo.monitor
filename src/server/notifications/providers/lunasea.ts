import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { alertWithTime } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ lunaseaTarget: anySetting, lunaseaUserID: anySetting, lunaseaDevice: anySetting });

export default defineProvider(
    "lunasea",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const target =
            settings.lunaseaTarget === "user"
                ? `user/${String(settings.lunaseaUserID)}`
                : `device/${String(settings.lunaseaDevice)}`;
        yield* http.post(`https://notify.lunasea.app/v1/custom/${target}`, alertWithTime(message));
        return "Sent Successfully.";
    })
);
