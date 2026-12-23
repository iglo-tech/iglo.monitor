// @ts-nocheck

/**
 * Halo PSA notification provider implementation
 */
import { DeliveryError } from "@/server/notification-error";
import NotificationProvider from "@/server/notification-providers/notification-provider";
import httpClient from "@/server/http-client";
import { version as igloMonitorVersion } from "@/package-meta";

class HaloPSA extends NotificationProvider {
    /**
     * Provider name used in registration
     * @type {string}
     */
    name = "HaloPSA";

    /**
     * Send notification to Halo PSA webhook
     * @param {object} notification - Notification configuration
     * @param {string} msg - Message content
     * @param {object|null} monitorJSON - Monitor configuration (null for cert expiry)
     * @param {object|null} heartbeatJSON - Heartbeat data
     * @returns {Promise<string>} Success message
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const okMsg = "Sent successfully.";

        try {
            // Determine status based on heartbeat
            let status = "UNKNOWN";
            if (heartbeatJSON?.status === 1) {
                status = "UP";
            } else if (heartbeatJSON?.status === 0) {
                status = "DOWN";
            } else if (monitorJSON == null && heartbeatJSON != null) {
                status = "NOTIFICATION";
            }

            /**
             * Payload structure expected by Halo PSA webhook
             * @type {object}
             */
            const payload = {
                title: "iglo.monitor Alert",
                status: status,
                monitor: monitorJSON?.name || "No Monitor",
                monitor_id: monitorJSON?.id || null,
                message: msg,
                timestamp: new Date().toISOString(),
                iglo_monitor_version: igloMonitorVersion || "unknown",
            };

            // Send POST request to Halo PSA webhook
            let config = {
                headers: {
                    "Content-Type": "application/json",
                },
            };

            if (notification.haloUsername && notification.haloPassword) {
                const data = notification.haloUsername + ":" + notification.haloPassword;
                const base64data = Buffer.from(data).toString("base64");

                config.headers.Authorization = `Basic ${base64data}`;
            }

            config = this.getAxiosConfigWithProxy(config);

            const result = await httpClient.post(notification.halowebhookurl, payload, config);

            // Check for successful HTTP response
            if (result.status === 200 || result.status === 201 || result.status === 204) {
                return okMsg;
            }

            throw new DeliveryError(
                `Received unexpected status code ${result.status} from notification provider HaloPSA`
            );
        } catch (error) {
            this.throwGeneralAxiosError(error);
        }
    }
}

export default HaloPSA;
