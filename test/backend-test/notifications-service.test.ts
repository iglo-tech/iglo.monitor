import { afterAll, describe, expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import { DeliveryFailed } from "@/server/notifications/delivery-failed";
import { Notifications } from "@/server/notifications/notifications";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { defineProvider, parseHeaders, textSetting } from "@/server/notifications/provider";
import type { ProviderServices } from "@/server/notifications/provider";
import { AppConfig } from "@/server/services/app-config";
import { SettingsStore } from "@/server/services/settings-store";
import { defaultAppConfig } from "@/../test/app-config";

const settingsStore = SettingsStore.layerFromSettings({
    get: () => Promise.resolve(null),
    set: () => Promise.resolve(),
});
const message = { text: "Contract Testing", monitor: null, heartbeat: null };

const makeRuntime = (proxy?: string) =>
    ManagedRuntime.make(
        Notifications.layer.pipe(
            Layer.provideMerge(OutgoingHttp.layer),
            Layer.provide(settingsStore),
            Layer.provide(
                Layer.succeed(AppConfig, {
                    ...defaultAppConfig,
                    notificationProxy: proxy === undefined ? undefined : Redacted.make(proxy),
                })
            )
        )
    );

const providerThat = (send: Effect.Effect<string, DeliveryFailed, ProviderServices>) =>
    defineProvider("contract", Schema.Struct({ url: textSetting }), () => send);
const deliver = (send: Effect.Effect<string, DeliveryFailed, ProviderServices>, settings: unknown = {}) =>
    Notifications.use((notifications) => notifications.send(providerThat(send), settings, message));
/** The text that the provider or the service gave as the reason. */
const reasonOf = ({ cause }: DeliveryFailed) => String(cause);

describe("Notifications", () => {
    const runtime = makeRuntime();
    afterAll(() => runtime.dispose());

    test("returns the text of the provider", async () => {
        expect(await runtime.runPromise(deliver(Effect.succeed("Sent.")))).toBe("Sent.");
    });

    test("fails with the reason of the provider", async () => {
        const failure = await runtime.runPromise(Effect.flip(deliver(DeliveryFailed.because("no credit"))));
        expect(reasonOf(failure)).toContain("no credit");
    });

    test("does not send with a setting of a wrong type, and does not repeat its value", async () => {
        let isSent = false;
        const send = Effect.sync(() => {
            isSent = true;
            return "Sent.";
        });
        const failure = await runtime.runPromise(Effect.flip(deliver(send, { url: ["private"] })));
        expect(reasonOf(failure)).toContain("A setting of the notification has the wrong type");
        expect(Bun.inspect(failure)).not.toContain("private");
        expect(isSent).toBe(false);
    });

    test("keeps a bug of a provider a bug", async () => {
        const bug = new Error("a bug");
        expect(await runtime.runPromise(deliver(Effect.die(bug))).catch((error: unknown) => error)).toBe(bug);
    });

    test("ends the delivery when its caller is interrupted", async () => {
        const isEnded = await runtime.runPromise(
            Effect.gen(function* () {
                const started = yield* Deferred.make<void>();
                const ended = yield* Deferred.make<boolean>();
                const send = Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(ended, true))
                );
                yield* deliver(send).pipe(Effect.raceFirst(Deferred.await(started)));
                return yield* Deferred.await(ended);
            })
        );
        expect(isEnded).toBe(true);
    });
});

test("a message on its way counts as not delivered when the runtime is disposed", async () => {
    const reached = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const service = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            request.signal.addEventListener("abort", () => closed.resolve());
            reached.resolve();
            return new Promise<Response>(() => {});
        },
    });
    const runtime = makeRuntime();
    const settings = { get: () => Promise.resolve(null), set: () => Promise.resolve() };
    const webhook = await new NotificationProviderRegistry(settings, undefined, runtime).get("webhook");
    const failure = webhook?.send({ type: "webhook", webhookURL: service.url.href }, "Contract Testing").catch(String);
    await reached.promise;
    await runtime.dispose();
    expect(await failure).toContain("The server stopped before the message was delivered");
    // The request ends too, instead of going on without anyone who waits for it.
    await closed.promise;
    await service.stop(true);
});

test("the client sends through the proxy for notifications", async () => {
    const requests: Array<string> = [];
    const proxy = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            requests.push(`${request.method} ${request.url}`);
            return new Response("answer");
        },
    });
    const runtime = makeRuntime(proxy.url.href);
    const answer = await runtime.runPromise(OutgoingHttp.use((http) => http.get("http://service.test/hook")));
    await runtime.dispose();
    await proxy.stop(true);
    expect(answer.data).toBe("answer");
    expect(requests).toEqual(["GET http://service.test/hook"]);
});

test("additional headers have to be JSON", async () => {
    expect(await Effect.runPromise(parseHeaders('{"X-A": 1}'))).toEqual([["X-A", 1]]);
    expect(reasonOf(await Effect.runPromise(Effect.flip(parseHeaders("X-A: 1"))))).toContain(
        "Additional Headers is not a valid JSON"
    );
});
