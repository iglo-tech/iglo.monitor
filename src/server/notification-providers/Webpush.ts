// @ts-nocheck

import NotificationProvider from "@/server/notification-providers/notification-provider";
import { defaultTimeout, parseProxy } from "@/server/http-client";
import webpush from "web-push";

class Webpush extends NotificationProvider {
    name = "Webpush";

    /**
     * @inheritDoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const okMsg = "Sent Successfully.";

        try {
            const publicVapidKey = await this.settings.get("webpushPublicVapidKey");
            const privateVapidKey = await this.settings.get("webpushPrivateVapidKey");

            webpush.setVapidDetails("https://github.com/iglo-tech/iglo.monitor", publicVapidKey, privateVapidKey);

            const data = JSON.stringify({
                title: "iglo.monitor",
                body: msg,
            });

            const { proxy } = this.getAxiosConfigWithProxy();
            this.interruption?.throwIfAborted();
            await webpush.sendNotification(notification.subscription, data, {
                timeout: defaultTimeout(),
                ...(proxy && { proxy: this.proxyOptions(proxy) }),
            });

            return okMsg;
        } catch (error) {
            this.throwGeneralAxiosError(error);
        }
    }

    /** Without `href`, which the library writes with the login into its debug output. */
    proxyOptions(proxy) {
        const { protocol, host, hostname, port, username, password } = parseProxy(proxy);
        return { protocol, host, hostname, port, username, password };
    }
}

export default Webpush;
