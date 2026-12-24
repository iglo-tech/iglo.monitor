import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { DeliveryFailed } from "@/server/notifications/delivery-failed";
import type { Message } from "@/server/notifications/message";
import type { Provider, ProviderServices } from "@/server/notifications/provider";
import { logModule } from "@/server/services/logging";

/** Delivers messages. The runtime interrupts those that are still on their way when it is disposed. */
export class Notifications extends Context.Service<
    Notifications,
    { send(provider: Provider, settings: unknown, message: Message): Effect.Effect<string, DeliveryFailed> }
>()("iglo.monitor/notifications/Notifications") {
    static readonly layer = Layer.effect(
        Notifications,
        Effect.gen(function* () {
            const services = yield* Effect.context<ProviderServices>();
            const send = Effect.fn("Notifications.send")(
                (provider: Provider, settings: unknown, message: Message) =>
                    provider.send(settings, message).pipe(
                        Effect.provideContext(services),
                        Effect.onInterrupt(() =>
                            Effect.logWarning(`A message was given up before it was delivered (${provider.type})`)
                        )
                    ),
                Effect.annotateLogs(logModule("notification"))
            );
            return Notifications.of({ send });
        })
    );
}
