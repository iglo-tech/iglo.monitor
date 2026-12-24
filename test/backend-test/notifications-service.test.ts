import { afterAll, describe, expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import { CurrentDelivery, failDelivery, failWith } from "@/server/notifications/delivery-failed";
import type { DeliveryFailed } from "@/server/notifications/delivery-failed";
import { Notifications } from "@/server/notifications/notifications";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import webhook from "@/server/notifications/providers/webhook";
import { defineProvider, parseHeaders, textSetting } from "@/server/notifications/provider";
import type { ProviderServices } from "@/server/notifications/provider";
import { AppConfig } from "@/server/services/app-config";
import { SettingsStore } from "@/server/services/settings-store";
import { defaultAppConfig } from "@/../test/app-config";

const settingsStore = Layer.mock(SettingsStore, { read: () => Effect.succeed(null) });
const message = { text: "Contract Testing", monitor: null, heartbeat: null };

const makeRuntime = (proxy?: string, logging: Layer.Layer<never> = Layer.empty) =>
    ManagedRuntime.make(
        Notifications.layer.pipe(
            Layer.provideMerge(OutgoingHttp.layer),
            Layer.provide(settingsStore),
            Layer.provide(
                Layer.succeed(AppConfig, {
                    ...defaultAppConfig,
                    notificationProxy: proxy === undefined ? undefined : Redacted.make(proxy),
                })
            ),
            Layer.provideMerge(logging)
        )
    );

const providerThat = (send: Effect.Effect<string, DeliveryFailed, ProviderServices | CurrentDelivery>) =>
    defineProvider("contract", Schema.Struct({ url: textSetting }), () => send);
const deliver = (
    send: Effect.Effect<string, DeliveryFailed, ProviderServices | CurrentDelivery>,
    settings: unknown = {}
) => Notifications.use((notifications) => notifications.send(providerThat(send), settings, message));
/** What is reachable from a value through any property, also a hidden one. */
function everythingIn(value: unknown, seen = new Set<unknown>()): Array<string> {
    if (typeof value === "function" || seen.has(value)) {
        return [];
    }
    if (typeof value !== "object" || value === null) {
        return [String(value)];
    }
    seen.add(value);
    const own = Object.entries(Object.getOwnPropertyDescriptors(value)).flatMap(([name, property]) => [
        name,
        ...everythingIn(property.value, seen),
    ]);
    return [...own, Bun.inspect(value, { depth: 20 })];
}

const delivery = { notification: {}, message: message.text, monitor: null, heartbeat: null };

describe("Notifications", () => {
    const runtime = makeRuntime();
    afterAll(() => runtime.dispose());

    test("returns the text of the provider", async () => {
        expect(await runtime.runPromise(deliver(Effect.succeed("Sent.")))).toBe("Sent.");
    });

    test("fails with the reason of the provider", async () => {
        const failure = await runtime.runPromise(Effect.flip(deliver(failWith("no credit"))));
        expect(failure.message).toContain("no credit");
    });

    test("accepts only a text of the code as the reason", () => {
        const answer = String(message.text);
        const isKnown = answer === "known";
        const reasons = [
            failWith("no credit", answer),
            failWith(isKnown ? "no credit" : "refused"),
            // @ts-expect-error The answer of a service goes into `reply`.
            failWith(answer),
            // @ts-expect-error The same as a part of the text.
            failWith(`refused: ${answer}`),
            // @ts-expect-error The same with an operator.
            failWith("refused: " + answer),
            // @ts-expect-error The same for one of two cases.
            failWith(isKnown ? "no credit" : `refused: ${answer}`),
        ];
        expect(reasons).toHaveLength(6);
    });

    test("does not send with a setting of a wrong type, and does not repeat its value", async () => {
        let isSent = false;
        const send = Effect.sync(() => {
            isSent = true;
            return "Sent.";
        });
        const failure = await runtime.runPromise(Effect.flip(deliver(send, { url: ["private"] })));
        expect(failure.message).toContain("A setting of the notification has the wrong type");
        expect(Bun.inspect(failure)).not.toContain("private");
        expect(isSent).toBe(false);
    });

    test("keeps nothing private in the error, also not in a cause", async () => {
        const reason = Object.assign(new Error("private-token refused", { cause: new Error("private-cause") }), {
            code: "ERR_REFUSED",
            response: {
                status: 403,
                url: "https://service.test/private-token",
                headers: { "x-private": "private-header" },
                data: "private-token is not known",
            },
        });
        const failure = await runtime.runPromise(
            Effect.flip(deliver(failDelivery(reason), { url: "https://service.test/private-token" }))
        );
        expect(failure.message).toStartWith(
            "The delivery failed (code=ERR_REFUSED) (HTTP 403 Forbidden from service.test)"
        );
        expect(everythingIn(failure).join("\n")).not.toMatch(/private-(token|header)|x-private/);
        expect(everythingIn(reason).join("\n")).toContain("private-header");
    });

    test("keeps nothing of a refused request in the error of a webhook", async () => {
        const service = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: () => new Response("private-token is not known", { status: 403, headers: { "x-private": "1" } }),
        });
        const settings = { type: "webhook", webhookURL: `${service.url.href}private-token?key=private-key` };
        const failure = await runtime.runPromise(
            Effect.flip(Notifications.use((notifications) => notifications.send(webhook, settings, message)))
        );
        await service.stop(true);
        expect(failure.message).toContain("HTTP 403 Forbidden");
        expect(everythingIn(failure).join("\n")).not.toContain("private");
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

/** A service that takes a request or a connection and never answers. */
const silentServices = {
    webhook(reached: () => void, closed: () => void) {
        const service = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
                request.signal.addEventListener("abort", closed);
                reached();
                return new Promise<Response>(() => {});
            },
        });
        return { settings: { webhookURL: service.url.href }, stop: () => service.stop(true) };
    },
    smtp(reached: () => void, closed: () => void) {
        const service = Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: { open: reached, close: closed, data: () => {} },
        });
        const settings = {
            smtpHost: "127.0.0.1",
            smtpPort: service.port,
            smtpFrom: "a@mail.test",
            smtpTo: "b@mail.test",
        };
        return { settings, stop: () => service.stop(true) };
    },
};

test.each(["webhook", "smtp"] as const)("a message through %s ends with the runtime, with a warning", async (type) => {
    const reached = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const { settings, stop } = silentServices[type](reached.resolve, closed.resolve);
    const warnings: Array<string> = [];
    const logger = Logger.make(({ logLevel, message: line }) => {
        warnings.push(`${logLevel}: ${String(line)}`);
    });
    const runtime = makeRuntime(undefined, Logger.layer([logger]));
    const registry = new NotificationProviderRegistry({ get: () => Promise.resolve(null) }, undefined, runtime);
    const provider = await registry.get(type);
    const failure = provider?.send({ type, ...settings }, "Contract Testing").catch(String);
    await reached.promise;
    await runtime.dispose();
    expect(await failure).toContain("The server stopped before the message was delivered");
    // The connection ends too, instead of going on without anyone who waits for it.
    await closed.promise;
    await stop();
    expect(warnings).toEqual([`Warn: A message was given up before it was delivered (${type})`]);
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
    const answer = await runtime.runPromise(
        OutgoingHttp.use((http) => http.get("http://service.test/hook")).pipe(
            Effect.provideService(CurrentDelivery, delivery)
        )
    );
    await runtime.dispose();
    await proxy.stop(true);
    expect(answer.data).toBe("answer");
    expect(requests).toEqual(["GET http://service.test/hook"]);
});

const parse = (text: string) => parseHeaders(text).pipe(Effect.provideService(CurrentDelivery, delivery));

test("additional headers have to be JSON", async () => {
    expect(await Effect.runPromise(parse('{"X-A": 1}'))).toEqual([["X-A", 1]]);
    expect((await Effect.runPromise(Effect.flip(parse("X-A: 1")))).message).toBe(
        "Additional Headers is not a valid JSON"
    );
});
