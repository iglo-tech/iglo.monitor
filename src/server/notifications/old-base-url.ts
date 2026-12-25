import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import { failDelivery } from "@/server/notifications/delivery-failed";
import { logModule } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";

/**
 * Old versions stored the address of this server in a notification of Slack or Rocket.Chat. It becomes the primary base
 * URL, unless there is one.
 */
export const adoptBaseURL = Effect.fn("adoptBaseURL")(
    function* (address: Schema.Json) {
        const settings = yield* SettingsStore;
        if (yield* settings.read("primaryBaseURL")) {
            yield* Effect.logInfo("Already there, no need to move the primary base URL");
            return;
        }
        yield* Effect.logInfo("Move the url to be the primary base URL");
        yield* settings.setAll("general", { primaryBaseURL: address });
    },
    Effect.catchTag("SettingsError", ({ cause }) => failDelivery(cause)),
    Effect.annotateLogs(logModule("slack"))
);
