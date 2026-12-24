import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { statusTitle } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { answerOf, anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ serverChanSendKey: anySetting });

const isAccepted = Schema.is(Schema.Struct({ code: Schema.Literal(0) }));

export default defineProvider(
    "ServerChan",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const key = String(settings.serverChanSendKey);
        // A key of version 3 has the number of its owner, who has a server of their own.
        const owner = /^sctp(\d+)t/i.exec(key)?.[1];
        const address = owner ? `https://${owner}.push.ft07.com/send` : "https://sctapi.ftqq.com";
        const response = yield* http.post(`${address}/${key}.send`, {
            title: statusTitle(message),
            desp: message.text,
        });
        const answer = answerOf(response);
        if (!isAccepted(answer)) {
            return yield* failWith("ServerChan did not accept the message", answer);
        }
        return "Sent Successfully.";
    })
);
