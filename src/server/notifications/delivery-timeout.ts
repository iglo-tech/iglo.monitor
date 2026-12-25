import * as Context from "effect/Context";
import { DEFAULT_TIMEOUT } from "@/server/http-client";

/** How long a service may take for a message, in milliseconds. */
export const DeliveryTimeout = Context.Reference<number>("iglo.monitor/notifications/DeliveryTimeout", {
    defaultValue: () => DEFAULT_TIMEOUT,
});
