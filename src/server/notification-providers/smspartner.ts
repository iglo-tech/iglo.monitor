// @ts-nocheck

import { DeliveryError } from "@/server/notification-error";
import NotificationProvider from "@/server/notification-providers/notification-provider";
import httpClient from "@/server/http-client";

class SMSPartner extends NotificationProvider {
    name = "SMSPartner";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const okMsg = "Sent Successfully.";
        const url = "https://api.smspartner.fr/v1/send";

        try {
            // smspartner does not support non ascii characters and only a maximum 639 characters
            let cleanMsg = msg.replace(/[^\x00-\x7F]/g, "").substring(0, 639);

            let data = {
                apiKey: notification.smspartnerApikey,
                sender: notification.smspartnerSenderName.substring(0, 11),
                phoneNumbers: notification.smspartnerPhoneNumber,
                message: cleanMsg,
            };

            let config = {
                headers: {
                    "Content-Type": "application/json",
                    "cache-control": "no-cache",
                    Accept: "application/json",
                },
            };
            config = this.getAxiosConfigWithProxy(config);

            let resp = await httpClient.post(url, data, config);

            if (resp.data.success !== true) {
                throw new DeliveryError("SMSPartner reported an error", resp.data);
            }

            return okMsg;
        } catch (error) {
            this.throwGeneralAxiosError(error);
        }
    }
}

export default SMSPartner;
