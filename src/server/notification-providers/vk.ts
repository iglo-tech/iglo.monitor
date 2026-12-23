// @ts-nocheck

import { DeliveryError } from "@/server/notification-error";
import NotificationProvider from "@/server/notification-providers/notification-provider";
import httpClient from "@/server/http-client";

class VK extends NotificationProvider {
    name = "VK";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const okMsg = "Sent Successfully.";
        const url = "https://api.vk.ru/method/messages.send";

        try {
            const data = new URLSearchParams({
                access_token: notification.vkAccessToken,
                v: notification.vkApiVersion,
                peer_id: notification.vkPeerId,
                message: msg,
                dont_parse_links: notification.vkDontParseLinks ? "1" : "0",
                random_id: String(Math.floor(Math.random() * 2147483647)),
            });

            const config = this.getAxiosConfigWithProxy({});
            const response = await httpClient.post(url, data, config);

            if (response.data?.error) {
                throw new DeliveryError(
                    `VK API returned error ${Number(response.data.error.error_code)}`,
                    response.data.error
                );
            }

            if (typeof response.data?.response === "undefined") {
                throw new DeliveryError("Invalid VK API response");
            }

            return okMsg;
        } catch (error) {
            this.throwGeneralAxiosError(error);
        }
    }
}

export default VK;
