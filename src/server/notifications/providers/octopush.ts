import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    octopushVersion: anySetting,
    octopushAPIKey: anySetting,
    octopushLogin: anySetting,
    octopushPhoneNumber: anySetting,
    octopushSMSType: anySetting,
    octopushSenderName: anySetting,
    octopushDMLogin: anySetting,
    octopushDMAPIKey: anySetting,
    octopushDMPhoneNumber: anySetting,
    octopushDMSenderName: anySetting,
    octopushDMSMSType: anySetting,
});

const hasErrorCode = Schema.is(Schema.Struct({ error_code: Schema.Unknown }));
const isAccepted = Schema.is(Schema.Struct({ error_code: Schema.Literal("000") }));

export default defineProvider(
    "octopush",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        // Octopush does not support other characters.
        const ascii = text.replaceAll(/\P{ASCII}/gu, "");
        const version = settings.octopushVersion;
        if (version === "2" || !version) {
            yield* http.post(
                "https://api.octopush.com/v1/public/sms-campaign/send",
                {
                    recipients: [{ phone_number: settings.octopushPhoneNumber }],
                    text: ascii,
                    type: settings.octopushSMSType,
                    purpose: "alert",
                    sender: settings.octopushSenderName,
                },
                {
                    headers: {
                        "api-key": String(settings.octopushAPIKey),
                        "api-login": String(settings.octopushLogin),
                        "cache-control": "no-cache",
                    },
                }
            );
        } else if (version === "1") {
            // Version 1 answers with status 200 also for an error.
            const { data } = yield* http.post(
                "https://www.octopush-dm.com/api/sms/json",
                {},
                {
                    headers: { "cache-control": "no-cache" },
                    params: {
                        user_login: settings.octopushDMLogin,
                        api_key: settings.octopushDMAPIKey,
                        sms_recipients: settings.octopushDMPhoneNumber,
                        sms_sender: settings.octopushDMSenderName,
                        sms_type: settings.octopushDMSMSType === "sms_premium" ? "FR" : "XXX",
                        transactional: "1",
                        sms_text: ascii,
                    },
                }
            );
            if (typeof data !== "object" || data === null) {
                return yield* failWith("Octopush did not confirm the message", data);
            }
            if (hasErrorCode(data) && !isAccepted(data)) {
                return yield* failWith("Octopush reported an error", data);
            }
        } else {
            return yield* failWith("Unknown Octopush version!");
        }
        return "Sent Successfully.";
    })
);
