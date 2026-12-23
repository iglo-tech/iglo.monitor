// @ts-nocheck

import { DeliveryError } from "@/server/notification-error";
import NotificationProvider from "@/server/notification-providers/notification-provider";
import httpClient from "@/server/http-client";

class Threema extends NotificationProvider {
    name = "threema";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const url = "https://msgapi.threema.ch/send_simple";

        let config = {
            headers: {
                Accept: "*/*",
                "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
            },
        };
        config = this.getAxiosConfigWithProxy(config);

        const data = {
            from: notification.threemaSenderIdentity,
            secret: notification.threemaSecret,
            text: msg,
        };

        switch (notification.threemaRecipientType) {
            case "identity":
                data.to = notification.threemaRecipient;
                break;
            case "phone":
                data.phone = notification.threemaRecipient;
                break;
            case "email":
                data.email = notification.threemaRecipient;
                break;
            default:
                throw new DeliveryError("Unsupported recipient type");
        }

        try {
            await httpClient.post(url, new URLSearchParams(data), config);
            return "Threema notification sent successfully.";
        } catch (error) {
            this.throwGeneralAxiosError(this.handleApiError(error));
        }
    }

    /**
     * Explain the known statuses of the Threema API
     * @param {any} error The error to handle
     * @returns {any} An error with the explanation, or the same error
     */
    handleApiError(error) {
        const explanation = {
            400: "Invalid recipient identity or account not set up for basic mode (400).",
            401: "Incorrect API identity or secret (401).",
            402: "No credits remaining (402).",
            404: "Recipient not found (404).",
            413: "Message is too long (413).",
            500: "Temporary internal server error (500).",
        }[error.response?.status];
        return typeof explanation === "string" ? new DeliveryError(explanation) : error;
    }
}

export default Threema;
