// @ts-nocheck

import NotificationProvider from "@/server/notification-providers/notification-provider";
import { sendWebPush } from "@/server/web-push-delivery";
import webpush from "web-push";
import * as Effect from "effect/Effect";

class Webpush extends NotificationProvider {
    name = "Webpush";

    constructor(settings, runtime) {
        super(settings);
        this.runtime = runtime;
    }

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
            const request = webpush.generateRequestDetails(notification.subscription, data);
            await this.runtime.runPromise(sendWebPush(request, proxy).pipe(Effect.mapError(({ cause }) => cause)));

            return okMsg;
        } catch (error) {
            this.throwGeneralAxiosError(error);
        }
    }
}

export default Webpush;
