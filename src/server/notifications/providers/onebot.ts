import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    httpAddr: Schema.String,
    accessToken: anySetting,
    msgType: anySetting,
    recieverId: anySetting,
});

/** The status is 200 also for an action that failed. "async" has no result yet. */
const isRefused = Schema.is(Schema.Struct({ status: Schema.Literal("failed") }));

export default defineProvider(
    "OneBot",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const address = settings.httpAddr.startsWith("http") ? settings.httpAddr : `http://${settings.httpAddr}`;
        const response = yield* http.post(
            `${address}${address.endsWith("/") ? "" : "/"}send_msg`,
            {
                auto_escape: true,
                message: `iglo.monitor Alert: ${text}`,
                ...(settings.msgType === "group"
                    ? { message_type: "group", group_id: settings.recieverId }
                    : { message_type: "private", user_id: settings.recieverId }),
            },
            { headers: { "Content-Type": "application/json", Authorization: `Bearer ${String(settings.accessToken)}` } }
        );
        const answer = answerOf(response);
        if (isRefused(answer)) {
            return yield* failWith("OneBot did not send the message", answer);
        }
        return "Sent Successfully.";
    })
);
