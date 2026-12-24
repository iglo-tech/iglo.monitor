import { sendNotification } from "@/server/notification-provider-registry";
import { commandExists } from "@/server/process-helper";
import type { NotificationInput } from "@/server/repositories/notifications";

function normalizeResendInterval(value: unknown) {
    const interval = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
    if (typeof interval !== "number" || !Number.isSafeInteger(interval) || interval < 0) {
        throw new Error("Resend interval must be a non-negative integer number of minutes");
    }
    return interval;
}

/** The fields that every provider has. Those of a provider are stored as they are. */
interface NotificationForm {
    readonly name?: unknown;
    readonly isDefault?: unknown;
    readonly resendInterval?: unknown;
}

/** What is stored for the form of a client. `applyExisting` is only for this one save. */
export function toNotificationInput(form: NotificationForm): NotificationInput {
    const { resendInterval = 0 } = form;
    const config = { ...form, applyExisting: false, resendInterval: normalizeResendInterval(resendInterval) };
    return { name: form.name, isDefault: form.isDefault || false, config: JSON.stringify(config) };
}

export class Notification {
    /**
     * Send a notification
     * @throws Error with fail msg
     */
    static async send(
        providerRegistry: Parameters<typeof sendNotification>[0],
        notification: Parameters<typeof sendNotification>[1],
        msg: string,
        monitorJSON: Parameters<typeof sendNotification>[3] = null,
        heartbeatJSON: Parameters<typeof sendNotification>[4] = null
    ) {
        return sendNotification(providerRegistry, notification, msg, monitorJSON, heartbeatJSON);
    }

    /** Whether the command `apprise` exists. */
    static async checkApprise() {
        return commandExists("apprise");
    }
}
