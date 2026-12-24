// @ts-nocheck

import NotificationProvider from "@/server/notification-providers/notification-provider";
import httpClient from "@/server/http-client";
import { UP } from "@/constants";

class GoAlert extends NotificationProvider {
    name = "GoAlert";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const okMsg = "Sent Successfully.";

        try {
            const data = new URLSearchParams({ summary: msg });
            if (heartbeatJSON != null) {
                data.set("dedup", `iglo.monitor-${monitorJSON.id}`);
            }
            if (heartbeatJSON != null && heartbeatJSON["status"] === UP) {
                data.set("action", "close");
            }
            const config = this.getAxiosConfigWithProxy({});
            await httpClient.post(
                `${notification.goAlertBaseURL}/api/v2/generic/incoming?token=${notification.goAlertToken}`,
                data,
                config
            );
            return okMsg;
        } catch (error) {
            this.throwGeneralAxiosError(error);
        }
    }
}

export default GoAlert;
