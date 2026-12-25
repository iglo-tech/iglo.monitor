// This provider works only with Teltonika RMS >= 7.14.0 devices.
// See: https://community.teltonika.lt/t/implementation-of-read-only-system-files-and-mobile-and-i-o-post-get-service-removal-with-rutos-7-14/12470
// API reference https://developers.teltonika-networks.com/reference/rut241/7.19.4/v1.11.1/messages
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { failWith, hidingIssued } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    teltonikaUrl: anySetting,
    teltonikaUsername: anySetting,
    teltonikaPassword: anySetting,
    teltonikaModem: anySetting,
    teltonikaPhoneNumber: anySetting,
    teltonikaUnsafeTls: anySetting,
});

const isSuccess = Schema.is(Schema.Struct({ success: Schema.Literal(true) }));
const readLogin = Schema.decodeUnknownOption(
    Schema.Struct({ data: Schema.Struct({ token: Schema.optional(Schema.Unknown) }) })
);

export default defineProvider(
    "Teltonika",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        // Only the origin of the address counts.
        const url = URL.parse(String(settings.teltonikaUrl));
        if (url === null) {
            return yield* failWith("Invalid URL");
        }
        const http = yield* OutgoingHttp;
        const headers = {
            "Content-Type": "application/json",
            "cache-control": "no-cache",
            Accept: "application/json",
        };
        // Many routers have a self-signed certificate.
        const tls = settings.teltonikaUnsafeTls ? { rejectUnauthorized: false } : undefined;

        // A token expires after 5 minutes, so every message logs in.
        const login = yield* http.post(
            `${url.origin}/api/login`,
            { username: settings.teltonikaUsername, password: settings.teltonikaPassword },
            { headers, tls }
        );
        if (!isSuccess(login.data)) {
            return yield* failWith("Login failed", login.data);
        }
        const session = Option.getOrUndefined(readLogin(login.data));
        if (session === undefined) {
            return yield* failWith("The router did not give a token");
        }

        const token = String(session.data.token);
        return yield* Effect.gen(function* () {
            const sent = yield* http.post(
                `${url.origin}/api/messages/actions/send`,
                {
                    data: {
                        modem: settings.teltonikaModem,
                        number: settings.teltonikaPhoneNumber,
                        // A message of the gateway has at most 160 characters.
                        message: text.slice(0, 159),
                    },
                },
                { headers: { ...headers, Authorization: `Bearer ${token}` }, tls }
            );
            if (!isSuccess(sent.data)) {
                return yield* failWith("The router reported an error", sent.data);
            }
            return "Sent Successfully.";
        }).pipe(hidingIssued(token));
    })
);
