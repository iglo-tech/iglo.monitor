import { failDelivery } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    callMeBotEndpoint: anySetting,
});

export default defineProvider(
    "CallMeBot",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const url = yield* Effect.try(() => new URL(String(settings.callMeBotEndpoint))).pipe(
            Effect.catch(({ cause }) => failDelivery(cause))
        );
        url.searchParams.set("text", text);
        yield* http.get(url.toString());
        return "Sent Successfully.";
    })
);
