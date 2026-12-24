// @ts-nocheck

import { DeliveryError } from "@/server/notification-error";
import NotificationProvider from "@/server/notification-providers/notification-provider";
import httpClient from "@/server/http-client";

/**
 * What API v1 answers to a text message ("OK; ID=297") or a call ("OK"). The documentation does not show the answer for
 * several recipients, so there can be several of these with any separator, but nothing else, such as one that failed or
 * is not complete.
 */
const CONFIRMED = /^(?:(?:[\s;,]|<br ?\/?>)*OK(?:; ?ID=\d+(?:, ?\d+)*)?)+(?:\s|<br ?\/?>)*$/;

/**
 * The answer without the token and the recipients. The owner has to see it, to tell a failure from a confirmation that
 * we do not know, and an answer with a setting in it is not shown at all.
 */
function withoutSettings(answer, { smseagleToken, smseagleRecipient }) {
    const recipients = String(smseagleRecipient ?? "")
        .split(",")
        .map((recipient) => recipient.trim())
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);
    let text = String(answer);
    if (smseagleToken) {
        text = text.replaceAll(smseagleToken, "<token>");
    }
    for (const recipient of recipients) {
        text = text.replaceAll(recipient, "<recipient>");
    }
    return text;
}

class SMSEagle extends NotificationProvider {
    name = "SMSEagle";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const okMsg = "Sent Successfully.";
        // Older versions had only API v1 and did not store the choice.
        const apiType = notification.smseagleApiType || "smseagle-apiv1";
        // The default of the form.
        const recipient = notification.smseagleRecipientType || "smseagle-to";

        try {
            if (apiType === "smseagle-apiv1") {
                // according to https://www.smseagle.eu/apiv1/
                let config = {
                    headers: {
                        "Content-Type": "application/x-www-form-urlencoded",
                    },
                };
                config = this.getAxiosConfigWithProxy(config);

                let sendMethod;
                let recipientType;
                let duration;
                let voiceId;

                if (recipient === "smseagle-contact") {
                    recipientType = "contactname";
                    sendMethod = "/send_tocontact";
                } else if (recipient === "smseagle-group") {
                    recipientType = "groupname";
                    sendMethod = "/send_togroup";
                } else if (recipient === "smseagle-to") {
                    recipientType = "to";
                    sendMethod = "/send_sms";
                    if (notification.smseagleMsgType === "smseagle-ring") {
                        sendMethod = "/ring_call";
                    } else if (notification.smseagleMsgType === "smseagle-tts") {
                        sendMethod = "/tts_call";
                    } else if (notification.smseagleMsgType === "smseagle-tts-advanced") {
                        sendMethod = "/tts_adv_call";
                        voiceId = notification.smseagleTtsModel ? notification.smseagleTtsModel : 1;
                    }
                    if (sendMethod !== "/send_sms") {
                        duration = notification.smseagleDuration ?? 10;
                    }
                }

                const url = new URL(notification.smseagleUrl + "/http_api" + sendMethod);

                url.searchParams.append("access_token", notification.smseagleToken);
                url.searchParams.append(recipientType, notification.smseagleRecipient);
                if (duration === undefined) {
                    url.searchParams.append("unicode", notification.smseagleEncoding ? "1" : "0");
                    url.searchParams.append("highpriority", notification.smseaglePriority ?? "0");
                } else {
                    url.searchParams.append("duration", duration);
                }
                // Not the message type: the form keeps a hidden one for a group or a contact, which always get a text.
                if (sendMethod !== "/ring_call") {
                    url.searchParams.append("message", msg);
                }
                if (voiceId) {
                    url.searchParams.append("voice_id", voiceId);
                }

                let resp = await httpClient.get(url.toString(), config);

                if (typeof resp.data !== "string" || !CONFIRMED.test(resp.data)) {
                    throw new DeliveryError("SMSEagle API returned an error", withoutSettings(resp.data, notification));
                }

                return okMsg;
            } else if (apiType === "smseagle-apiv2") {
                // according to https://www.smseagle.eu/docs/apiv2/
                let config = {
                    headers: {
                        "access-token": notification.smseagleToken,
                        "Content-Type": "application/json",
                    },
                };
                config = this.getAxiosConfigWithProxy(config);

                let encoding = notification.smseagleEncoding ? "unicode" : "standard";
                let priority = notification.smseaglePriority ?? 0;

                let postData = {
                    text: msg,
                    encoding: encoding,
                    priority: priority,
                };

                if (notification.smseagleRecipientContact) {
                    postData["contacts"] = notification.smseagleRecipientContact.split(",").map(Number);
                }
                if (notification.smseagleRecipientGroup) {
                    postData["groups"] = notification.smseagleRecipientGroup.split(",").map(Number);
                }
                if (notification.smseagleRecipientTo) {
                    postData["to"] = notification.smseagleRecipientTo.split(",");
                }

                let endpoint = "/messages/sms";

                if (notification.smseagleMsgType !== "smseagle-sms") {
                    postData["duration"] = notification.smseagleDuration ?? 10;

                    if (notification.smseagleMsgType === "smseagle-ring") {
                        endpoint = "/calls/ring";
                    } else if (notification.smseagleMsgType === "smseagle-tts") {
                        endpoint = "/calls/tts";
                    } else if (notification.smseagleMsgType === "smseagle-tts-advanced") {
                        endpoint = "/calls/tts_advanced";
                        postData["voice_id"] = notification.smseagleTtsModel ?? 1;
                    }
                }

                let resp = await httpClient.post(notification.smseagleUrl + "/api/v2" + endpoint, postData, config);

                const queuedCount = resp.data.filter((x) => x.status === "queued").length;
                const unqueuedCount = resp.data.length - queuedCount;

                if (resp.status !== 200 || queuedCount === 0) {
                    if (!resp.data.length) {
                        throw new DeliveryError("SMSEagle API returned an empty response");
                    }
                    throw new DeliveryError("SMSEagle API returned an error", resp.data);
                }

                if (unqueuedCount) {
                    return `Sent ${queuedCount}/${resp.data.length} Messages Successfully.`;
                }

                return okMsg;
            }

            throw new DeliveryError("The SMSEagle API type is unknown");
        } catch (error) {
            this.throwGeneralAxiosError(error);
        }
    }
}

export default SMSEagle;
