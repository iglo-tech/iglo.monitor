import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import { DeliveryFailed } from "@/server/notifications/delivery-failed";
import type { Message } from "@/server/notifications/message";
import type { Provider, ProviderServices } from "@/server/notifications/provider";
import { logModule } from "@/server/services/logging";

/**
 * Delivers messages. When the runtime is disposed it gives up those that are still on their way, and their callers
 * learn that they were not delivered.
 */
export class Notifications extends Context.Service<
    Notifications,
    { send(provider: Provider, settings: unknown, message: Message): Effect.Effect<string, DeliveryFailed> }
>()("iglo.monitor/notifications/Notifications") {
    static readonly layer = Layer.effect(
        Notifications,
        Effect.gen(function* () {
            const services = yield* Effect.context<ProviderServices>();
            const deliveries = yield* FiberSet.make<string, DeliveryFailed>();

            const send = Effect.fn("Notifications.send")(
                function* (provider: Provider, settings: unknown, message: Message) {
                    const delivery = yield* FiberSet.run(
                        deliveries,
                        provider.send(settings, message).pipe(Effect.provideContext(services))
                    );
                    const exit = yield* Fiber.await(delivery).pipe(Effect.onInterrupt(() => Fiber.interrupt(delivery)));
                    if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
                        yield* Effect.logWarning(
                            `The server stopped before a message was delivered (${provider.type})`
                        );
                        return yield* DeliveryFailed.because("The server stopped before the message was delivered");
                    }
                    return yield* exit;
                },
                Effect.annotateLogs(logModule("notification"))
            );

            return Notifications.of({ send });
        })
    );
}
