import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { failStopped } from "@/server/notifications/delivery-failed";
import type { DeliveryFailed } from "@/server/notifications/delivery-failed";
import type { Message } from "@/server/notifications/message";
import type { Provider, ProviderServices } from "@/server/notifications/provider";
import { logModule } from "@/server/services/logging";

/** How long deliveries may still take once the server stops. */
const STOP_LIMIT = "10 seconds";

/** Delivers messages. The runtime interrupts those that are still on their way when it is disposed. */
export class Notifications extends Context.Service<
    Notifications,
    {
        send(provider: Provider, settings: unknown, message: Message): Effect.Effect<string, DeliveryFailed>;
        /** Runs the delivery of a provider that is not rewritten yet, with the same end at a stop as `send`. */
        deliver<A, E>(type: string, delivery: Effect.Effect<A, E>): Effect.Effect<A, E | DeliveryFailed>;
        /** Starts the time limit of a stop. Then all deliveries fail, also those that would start later. */
        readonly endAtStop: Effect.Effect<void>;
    }
>()("iglo.monitor/notifications/Notifications") {
    static readonly layer = Layer.effect(
        Notifications,
        Effect.gen(function* () {
            const services = yield* Effect.context<ProviderServices>();
            const scope = yield* Effect.scope;
            const isStopping = yield* Ref.make(false);
            const limit = yield* Deferred.make<void>();
            const running = yield* Ref.make(0);

            const deliver = Effect.fn("Notifications.deliver")(
                function* <A, E>(type: string, delivery: Effect.Effect<A, E>) {
                    if (yield* Deferred.isDone(limit)) {
                        return yield* failStopped;
                    }
                    return yield* Effect.acquireUseRelease(
                        Ref.update(running, (count) => count + 1),
                        () => Effect.raceFirst(delivery, Effect.andThen(Deferred.await(limit), failStopped)),
                        () => Ref.update(running, (count) => count - 1)
                    ).pipe(
                        Effect.onInterrupt(() =>
                            Effect.logWarning(`A message was given up before the service confirmed it (${type})`)
                        )
                    );
                },
                Effect.annotateLogs(logModule("notification"))
            );

            const endDeliveries = Effect.gen(function* () {
                yield* Effect.sleep(STOP_LIMIT);
                const count = yield* Ref.get(running);
                if (count > 0) {
                    const messages = count === 1 ? "message" : "messages";
                    yield* Effect.logWarning(`Gave up ${count} ${messages}, because the server stops`);
                }
                yield* Deferred.succeed(limit, undefined);
            }).pipe(Effect.annotateLogs(logModule("notification")));

            return Notifications.of({
                send: (provider, settings, message) =>
                    deliver(provider.type, provider.send(settings, message).pipe(Effect.provideContext(services))),
                deliver,
                endAtStop: Effect.gen(function* () {
                    if (!(yield* Ref.getAndSet(isStopping, true))) {
                        yield* Effect.forkIn(endDeliveries, scope);
                    }
                }),
            });
        })
    );
}
