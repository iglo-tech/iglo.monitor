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

        const args = ["-vv", "-b", String(msg), String(notification.appriseURL)];
        if (notification.title) {
            args.push("-t");
            args.push(String(notification.title));
        }
        await runApprise(args);
        return okMsg;
    }
}

export default Apprise;
