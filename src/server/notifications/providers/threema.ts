import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    threemaSenderIdentity: anySetting,
    threemaSecret: anySetting,
    threemaRecipient: anySetting,
    threemaRecipientType: anySetting,
});

/** The parameter for each type of recipient. */
const RECIPIENT_PARAMETERS = new Map<unknown, string>([
    ["identity", "to"],
    ["phone", "phone"],
    ["email", "email"],
]);

function explanationOf(status: number) {
    switch (status) {
        case 400:
            return "Invalid recipient identity or account not set up for basic mode (400).";
        case 401:
            return "Incorrect API identity or secret (401).";
        case 402:
            return "No credits remaining (402).";
        case 404:
            return "Recipient not found (404).";
        case 413:
            return "Message is too long (413).";
        case 500:
            return "Temporary internal server error (500).";
        default:
            return undefined;
    }
}

export default defineProvider(
    "threema",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const parameter = RECIPIENT_PARAMETERS.get(settings.threemaRecipientType);
        if (parameter === undefined) {
            return yield* failWith("Unsupported recipient type");
        }
        const http = yield* OutgoingHttp;
        const { status } = yield* http.post(
            "https://msgapi.threema.ch/send_simple",
            new URLSearchParams({
                from: String(settings.threemaSenderIdentity),
                secret: String(settings.threemaSecret),
                text,
                [parameter]: String(settings.threemaRecipient),
            }),
            {
                headers: {
                    Accept: "*/*",
                    "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
                },
                isAccepted: (answered) => explanationOf(answered) !== undefined,
            }
        );
        const explanation = explanationOf(status);
        if (explanation !== undefined) {
            return yield* failWith(explanation);
        }
        return "Threema notification sent successfully.";
    })
);
