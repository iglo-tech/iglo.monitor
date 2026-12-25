import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { runApprise } from "@/server/apprise-program";
import { hidingProgramProxies, tryDelivery } from "@/server/notifications/delivery-failed";
import { DeliveryTimeout } from "@/server/notifications/delivery-timeout";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ appriseURL: anySetting, title: anySetting });

export default defineProvider(
    "apprise",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const title = settings.title ? ["-t", String(settings.title)] : [];
        // Nothing after `--` is read as an option.
        const args = ["-vv", "-b", text, ...title, "--", String(settings.appriseURL)];
        const limit = yield* DeliveryTimeout;
        yield* hidingProgramProxies(tryDelivery((interruption) => runApprise(args, interruption, limit)));
        return "Sent Successfully.";
    })
);
