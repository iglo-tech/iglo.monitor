// @ts-nocheck

import { DeliveryError } from "@/server/notification-error";
import NotificationProvider from "@/server/notification-providers/notification-provider";
import httpClient from "@/server/http-client";

class SMSPlanet extends NotificationProvider {
    name = "SMSPlanet";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const okMsg = "Sent Successfully.";
        const url = "https://api2.smsplanet.pl/sms";

        try {
            let config = {
                headers: {
                    Authorization: "Bearer " + notification.smsplanetApiToken,
                },
            };
            config = this.getAxiosConfigWithProxy(config);

            const data = new URLSearchParams({
                from: notification.smsplanetSenderName,
                msg: msg.replace(/🔴/, "❌"),
            });
            for (const number of notification.smsplanetPhoneNumbers.split(/[,;\n]/)) {
                if (number.trim()) {
                    data.append("to", number.trim());
                }
            }

            let response = await httpClient.post(url, data, config);
            if (!response.data?.messageId) {
                throw new DeliveryError("SMSPlanet server did not respond with the expected result", response.data);
            }

            return okMsg;
        } catch (error) {
            this.throwGeneralAxiosError(error);
        }
    }
}

export default SMSPlanet;
