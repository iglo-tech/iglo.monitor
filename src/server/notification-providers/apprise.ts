// @ts-nocheck

import { DeliveryError } from "@/server/notification-error";
import NotificationProvider from "@/server/notification-providers/notification-provider";
import { runCommand } from "@/server/process-helper";

class Apprise extends NotificationProvider {
    name = "apprise";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const okMsg = "Sent Successfully.";

        const args = ["-vv", "-b", msg, notification.appriseURL];
        if (notification.title) {
            args.push("-t");
            args.push(notification.title);
        }
        const s = await runCommand("apprise", args);

        const output = s.stdout;
        if (!output) {
            throw new DeliveryError("ERROR: maybe apprise not found");
        }

        if (output) {
            if (!output.includes("ERROR")) {
                return okMsg;
            }

            throw new DeliveryError(
                "Apprise reported an error",
                output.split("\n").find((line) => line.includes("ERROR"))
            );
        } else {
            return "No output from apprise";
        }
    }
}

export default Apprise;
