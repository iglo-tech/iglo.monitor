// @ts-nocheck

import { DeliveryError } from "@/server/notification-error";
import NotificationProvider from "@/server/notification-providers/notification-provider";
import httpClient from "@/server/http-client";
import { UP, DOWN } from "@/constants";
import { getMonitorRelativeURL } from "@/util/monitor-url";

const successMessage = "Sent Successfully.";

class PagerDuty extends NotificationProvider {
    name = "PagerDuty";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        try {
            if (heartbeatJSON == null) {
                const title = "iglo.monitor Alert";
                const monitor = {
                    type: "ping",
                    url: "iglo.monitor Test Button",
                };
                return this.postNotification(notification, title, msg, monitor);
            }

            if (heartbeatJSON.status === UP) {
                const title = "iglo.monitor Monitor ✅ Up";
                return this.postNotification(notification, title, heartbeatJSON.msg, monitorJSON, "resolve");
            }

            if (heartbeatJSON.status === DOWN) {
                const title = "iglo.monitor Monitor 🔴 Down";
                return this.postNotification(notification, title, heartbeatJSON.msg, monitorJSON, "trigger");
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
            throw new DeliveryError("PagerDuty notification failed with invalid response!");
        }
        if (result.status < 200 || result.status >= 300) {
            throw new DeliveryError("PagerDuty notification failed with status code " + result.status);
        }
    }

    /**
     * Send the message
     * @param {SQLiteModel} notification Message title
     * @param {string} title Message title
     * @param {string} body Message
     * @param {object} monitorInfo Monitor details (For Up/Down only)
     * @param {?string} eventAction Action event for PagerDuty (trigger, acknowledge, resolve)
     * @returns {Promise<string>} Success message
     */
    async postNotification(notification, title, body, monitorInfo, eventAction = "trigger") {
        let monitorUrl;
        if (monitorInfo.type === "port") {
            monitorUrl = monitorInfo.hostname;
            if (monitorInfo.port) {
                monitorUrl += ":" + monitorInfo.port;
            }
        } else if (monitorInfo.hostname != null) {
            monitorUrl = monitorInfo.hostname;
        } else {
            monitorUrl = monitorInfo.url;
        }

        if (eventAction === "resolve") {
            if (notification.pagerdutyAutoResolve === "0") {
                return "no action required";
            }
            eventAction = notification.pagerdutyAutoResolve;
        }

        const options = {
            method: "POST",
            url: notification.pagerdutyIntegrationUrl,
            headers: { "Content-Type": "application/json" },
            data: {
                payload: {
                    summary: monitorInfo.name ? `[${title}] [${monitorInfo.name}] ${body}` : `[${title}] ${body}`,
                    severity: notification.pagerdutyPriority || "warning",
                    source: monitorUrl,
                },
                routing_key: notification.pagerdutyIntegrationKey,
                event_action: eventAction,
                dedup_key: monitorInfo.id ? "iglo.monitor/" + monitorInfo.id : "iglo.monitor/test",
            },
        };

        const baseURL = await this.settings.get("primaryBaseURL");
        if (baseURL && monitorInfo) {
            options.client = "iglo.monitor";
            options.client_url = baseURL + getMonitorRelativeURL(monitorInfo.id);
        }

        let result = await httpClient.post(options.url, options.data, this.getAxiosConfigWithProxy(options));
        this.checkResult(result);
        if (result.statusText != null) {
            return "PagerDuty notification succeed: " + result.statusText;
        }

        return successMessage;
    }
}

export default PagerDuty;
