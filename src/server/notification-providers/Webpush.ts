// @ts-nocheck

import { DeliveryError } from "@/server/notification-error";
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
            const limit = defaultTimeout();
            const delivery = webpush.sendNotification(notification.subscription, data, {
                timeout: limit,
                ...(proxy && { proxy: this.proxyOptions(proxy) }),
            });
            await this.within(limit, delivery);

            return okMsg;
        } catch (error) {
            this.throwGeneralAxiosError(error);
        }
    }

    /**
     * The `timeout` of the library ends a silent connection. It is not a total limit, and it does not start before a
     * proxy has opened its tunnel.
     */
    async within(limit, delivery) {
        const { promise: expired, reject } = Promise.withResolvers();
        const timer = setTimeout(() => reject(new DeliveryError("The delivery did not finish in time")), limit);
        try {
            await Promise.race([delivery, expired]);
        } finally {
            clearTimeout(timer);
        }
    }

    /** Without `href`, which the library writes with the login into its debug output. */
    proxyOptions(proxy) {
        const { protocol, host, hostname, port, username, password } = parseProxy(proxy);
        return { protocol, host, hostname, port, username, password };
    }
}

export default Webpush;
