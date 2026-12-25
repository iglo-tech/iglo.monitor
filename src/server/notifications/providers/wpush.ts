import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { statusTitle } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ wpushAPIkey: anySetting, wpushChannel: anySetting });

const isAccepted = Schema.is(Schema.Struct({ code: Schema.Literal(0) }));

export default defineProvider(
    "WPush",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const { data } = yield* http.post("https://api.wpush.cn/api/v1/send", {
            title: statusTitle(message),
            content: message.text,
            apikey: settings.wpushAPIkey,
            channel: settings.wpushChannel,
        });
        if (!isAccepted(data)) {
            return yield* failWith("WPush reported an error", data);
        }
        return "Sent Successfully.";
    })
);
