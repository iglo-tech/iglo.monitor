// @ts-nocheck

import { DeliveryError } from "@/server/notification-error";
import NotificationProvider from "@/server/notification-providers/notification-provider";
import httpClient from "@/server/http-client";
import { UP, DOWN } from "@/constants";
import { getMonitorRelativeURL } from "@/util/monitor-url";

const successMessage = "Sent Successfully.";

class PagerTree extends NotificationProvider {
    name = "PagerTree";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        try {
            if (heartbeatJSON == null) {
                // general messages
                return this.postNotification(notification, msg, monitorJSON, heartbeatJSON);
            }

            if (heartbeatJSON.status === UP && notification.pagertreeAutoResolve === "resolve") {
                return this.postNotification(
                    notification,
                    null,
                    monitorJSON,
                    heartbeatJSON,
                    notification.pagertreeAutoResolve
                );
            }

            if (heartbeatJSON.status === DOWN) {
                const title = `iglo.monitor Monitor "${monitorJSON.name}" is DOWN`;
                return this.postNotification(notification, title, monitorJSON, heartbeatJSON);
            }
        } catch (error) {
            this.throwGeneralAxiosError(error);
        }
    }

    /**
     * Check if result is successful, result code should be in range 2xx
     * @param {object} result Axios response object
     * @returns {void}
     * @throws {Error} The status code is not in range 2xx
     */
    checkResult(result) {
        if (result.status == null) {
            throw new DeliveryError("PagerTree notification failed with invalid response!");
        }
        if (result.status < 200 || result.status >= 300) {
            throw new DeliveryError("PagerTree notification failed with status code " + result.status);
        }
    }

    /**
     * Send the message
     * @param {SQLiteModel} notification Message title
     * @param {string} title Message title
     * @param {object} monitorJSON Monitor details (For Up/Down only)
     * @param {object} heartbeatJSON Heartbeat details (For Up/Down only)
     * @param {?string} eventAction Action event for PagerTree (create, resolve)
     * @returns {Promise<string>} Success state
     */
    async postNotification(notification, title, monitorJSON, heartbeatJSON, eventAction = "create") {
        if (eventAction == null) {
            return "No action required";
        }

        const options = {
            method: "POST",
            url: notification.pagertreeIntegrationUrl,
            headers: { "Content-Type": "application/json" },
            data: {
                event_type: eventAction,
                id: heartbeatJSON?.monitorID || "iglo-monitor",
                title: title,
                urgency: notification.pagertreeUrgency,
                heartbeat: heartbeatJSON,
                monitor: monitorJSON,
            },
        };

        const baseURL = await this.settings.get("primaryBaseURL");
        if (baseURL && monitorJSON) {
            options.client = "iglo.monitor";
            options.client_url = baseURL + getMonitorRelativeURL(monitorJSON.id);
        }

        let result = await httpClient.post(options.url, options.data, this.getAxiosConfigWithProxy(options));
        this.checkResult(result);
        if (result.statusText != null) {
            return "PagerTree notification succeed: " + result.statusText;
        }

        return successMessage;
    }
}

export default PagerTree;
