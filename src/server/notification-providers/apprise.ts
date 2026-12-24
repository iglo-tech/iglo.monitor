// @ts-nocheck

import { runApprise } from "@/server/apprise-program";
import NotificationProvider from "@/server/notification-providers/notification-provider";

class Apprise extends NotificationProvider {
    name = "apprise";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const okMsg = "Sent Successfully.";

        const args = ["-vv", "-b", String(msg)];
        if (notification.title) {
            args.push("-t");
            args.push(String(notification.title));
        }
        // Nothing after `--` is read as an option.
        args.push("--", String(notification.appriseURL));
        await runApprise(args, this.interruption);
        return okMsg;
    }
}

export default Apprise;
