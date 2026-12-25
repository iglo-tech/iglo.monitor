import { createECDH, randomBytes } from "node:crypto";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as TestClock from "effect/testing/TestClock";
import { generateSecretKey, getPublicKey, nip19, Relay } from "nostr-tools";
import webpush from "web-push";
import httpClient from "@/server/http-client";
import { NotificationProviderRegistry, sendNotification } from "@/server/notification-provider-registry";
import type { StoredNotification } from "@/server/notification-provider-registry";
import { Notifications } from "@/server/notifications/notifications";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { AppConfig } from "@/server/services/app-config";
import { SettingsStore } from "@/server/services/settings-store";
import { defaultAppConfig } from "@/../test/app-config";
import { httpProviders } from "@/../test/integration-test/contracts/providers";

// The limit of a stop ends the wait for a delivery, but the code of an old provider goes on.

const FAILED = "Error: The server stopped before the service confirmed the message";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
        await cleanup();
    }
});

const vapid = webpush.generateVAPIDKeys();
const stored = new Map([
    ["primaryBaseURL", "http://monitor.test"],
    ["webpushPublicVapidKey", vapid.publicKey],
    ["webpushPrivateVapidKey", vapid.privateKey],
]);

/** The notifications with a clock that only the test moves. Every setting is read after `whenReadable`. */
function makeNotifications(whenReadable: Promise<unknown> = Promise.resolve(), onRead = () => {}) {
    const read = async (key: string) => {
        onRead();
        await whenReadable;
        return stored.get(key) ?? null;
    };
    const runtime = ManagedRuntime.make(
        Notifications.layer.pipe(
            Layer.provide(OutgoingHttp.layer),
            Layer.provide(Layer.mock(SettingsStore, { read: (key) => Effect.promise(() => read(key)) })),
            Layer.provide(Layer.succeed(AppConfig, defaultAppConfig)),
            Layer.provideMerge(TestClock.layer()),
            // Each of the many stops would log its warning.
            Layer.provideMerge(Logger.layer([]))
        )
    );
    cleanups.push(() => runtime.dispose());
    const registry = new NotificationProviderRegistry({ get: read }, undefined, runtime);
    return {
        send: (type: string, config: StoredNotification) =>
            sendNotification(registry, { type, ...config }, "Contract Testing").then(String, String),
        pass: (time: Duration.Input) => runtime.runPromise(TestClock.adjust(time)),
        /** Lets the whole time limit of a stop pass. */
        async reachLimit() {
            await runtime.runPromise(Notifications.use(({ endAtStop }) => endAtStop));
            await runtime.runPromise(TestClock.adjust("10 seconds"));
        },
    };
}

/** Time for a provider to take a step that it must not take. */
const settle = () => Bun.sleep(100);

describe("the shared HTTP client", () => {
    test("starts no further request of any provider after the limit", async () => {
        const answer = Promise.withResolvers<void>();
        const secondStep = Promise.withResolvers<void>();
        let begun = Promise.withResolvers<void>();
        let hasEnded = false;
        const late: Array<{ url: string; isEnded: boolean | undefined }> = [];
        const fetched = spyOn(globalThis, "fetch");
        cleanups.push(() => fetched.mockRestore());
        // A service that answers although the request has ended.
        const respond = async (url: unknown, init?: RequestInit) => {
            begun.resolve();
            if (hasEnded) {
                late.push({ url: String(url), isEnded: init?.signal?.aborted });
                secondStep.resolve();
            }
            await answer.promise;
            return Response.json({ ok: true, success: true, code: 200, data: { token: "token" } });
        };
        fetched.mockImplementation(Object.assign(respond, { preconnect: fetch.preconnect }));

        const running: Array<{ name: string; reachLimit: () => Promise<void>; failure: Promise<string> }> = [];
        for (const [name, { config }] of httpProviders) {
            begun = Promise.withResolvers<void>();
            const { send, reachLimit } = makeNotifications(answer.promise, begun.resolve);
            const failure = send(name.split("/")[0], config);
            running.push({ name, reachLimit, failure });
            // It waits for a setting or for an answer now. One that fails before that fails the test below.
            await Promise.race([begun.promise, failure]);
        }
        await Promise.all(running.map(({ reachLimit }) => reachLimit()));
        hasEnded = true;
        for (const { name, failure } of running) {
            expect([name, await failure]).toEqual([name, FAILED]);
        }
        answer.resolve();
        // At least one old provider takes a second step. Without it, the test would see nothing.
        await secondStep.promise;
        await settle();
        expect(late.filter(({ isEnded }) => !isEnded)).toEqual([]);
    });

    test("sends nothing for a delivery that has ended", async () => {
        let requests = 0;
        const service = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: () => {
                requests++;
                return new Response("ok");
            },
        });
        cleanups.push(() => service.stop(true));
        await httpClient.post(service.url.href, "message", { interruption: new AbortController().signal });
        expect(requests).toBe(1);
        const failure = httpClient.post(service.url.href, "message", { interruption: AbortSignal.abort() });
        expect(
            await failure.then(
                () => "sent",
                () => "failed"
            )
        ).toBe("failed");
        await settle();
        expect(requests).toBe(1);
    });
});

test("Web push sends nothing if its keys are read only after the limit", async () => {
    let connections = 0;
    const service = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
            open: (socket) => {
                connections++;
                socket.end();
            },
            data: () => {},
        },
    });
    cleanups.push(() => service.stop(true));
    const subscription = {
        endpoint: `https://127.0.0.1:${service.port}/device`,
        keys: {
            p256dh: createECDH("prime256v1").generateKeys("base64url"),
            auth: randomBytes(16).toString("base64url"),
        },
    };
    await makeNotifications().send("Webpush", { subscription });
    expect(connections).toBe(1);

    const keys = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const { send, reachLimit } = makeNotifications(keys.promise, reading.resolve);
    const failure = send("Webpush", { subscription });
    await reading.promise;
    await reachLimit();
    expect(await failure).toBe(FAILED);
    keys.resolve();
    await settle();
    expect(connections).toBe(1);
});

const WEB_PUSH_PHASES = [
    { phase: "the send", proxied: false },
    { phase: "the opening of the proxy tunnel", proxied: true },
];

for (const { phase, proxied } of WEB_PUSH_PHASES) {
    test(`the limit of a stop ends Web push during ${phase}`, async () => {
        const reached = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<void>();
        // Takes the connection and says nothing, as a push service or as a proxy.
        const silent = Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: {
                data: () => reached.resolve(),
                close: () => closed.resolve(),
            },
        });
        cleanups.push(() => silent.stop(true));
        const before = process.env.notification_proxy;
        cleanups.push(() => {
            if (before === undefined) {
                delete process.env.notification_proxy;
            } else {
                process.env.notification_proxy = before;
            }
        });
        if (proxied) {
            process.env.notification_proxy = `http://127.0.0.1:${silent.port}`;
        } else {
            delete process.env.notification_proxy;
        }
        const subscription = {
            endpoint: proxied ? "https://push.test/device" : `https://127.0.0.1:${silent.port}/device`,
            keys: {
                p256dh: createECDH("prime256v1").generateKeys("base64url"),
                auth: randomBytes(16).toString("base64url"),
            },
        };
        const { send, reachLimit } = makeNotifications();
        const failure = send("Webpush", { subscription });
        await reached.promise;
        await reachLimit();
        expect(await failure).toBe(FAILED);
        await closed.promise;
    });
}

const publicKey = () => nip19.npubEncode(getPublicKey(generateSecretKey()));

/** A relay that lets connections in after `whenOpen`, and answers when the test says so. */
function makeRelay({ whenOpen = Promise.resolve(), asksForLogin = true } = {}) {
    const reached = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const givenUp = Promise.withResolvers<void>();
    const messages: Array<string> = [];
    const answers: Array<(isAccepted: boolean) => void> = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        // Or the relay itself ends a connection that waits, after 10 seconds.
        idleTimeout: 0,
        async fetch(request, bun) {
            request.signal.addEventListener("abort", () => givenUp.resolve());
            reached.resolve();
            await whenOpen;
            return bun.upgrade(request) ? undefined : new Response("", { status: 400 });
        },
        websocket: {
            open: (socket) => {
                if (asksForLogin) {
                    socket.send(JSON.stringify(["AUTH", "challenge"]));
                }
            },
            close: () => closed.resolve(),
            message(socket, text) {
                const [kind, event]: [string, { id: string }] = JSON.parse(String(text));
                messages.push(kind);
                answers.push((isAccepted) => {
                    socket.send(JSON.stringify(["NOTICE", "a notice"]));
                    socket.send(JSON.stringify(["OK", event.id, isAccepted, isAccepted ? "" : "auth-required: no"]));
                });
            },
        },
    });
    cleanups.push(() => server.stop(true));
    return {
        address: `ws://127.0.0.1:${server.port}`,
        reached: reached.promise,
        closed: closed.promise,
        givenUp: givenUp.promise,
        messages,
        answers,
    };
}

async function untilMessages(relay: { messages: Array<string> }, count: number) {
    while (relay.messages.length < count) {
        await Bun.sleep(5);
    }
}

const configOf = (relays: Array<{ address: string }>) => ({
    sender: nip19.nsecEncode(generateSecretKey()),
    recipients: `${publicKey()}\n${publicKey()}`,
    relays: relays.map(({ address }) => address).join("\n"),
});

/** Counts what the provider starts at a relay, also on a connection that is closed already. */
function countSteps() {
    const spies = [
        spyOn(Relay.prototype, "connect"),
        spyOn(Relay.prototype, "publish"),
        spyOn(Relay.prototype, "auth"),
    ];
    cleanups.push(() => {
        for (const spy of spies) {
            spy.mockRestore();
        }
    });
    return () => spies.map(({ mock }) => mock.calls.length);
}

describe("Nostr", () => {
    test.each([true, false])(
        "ends at the limit while the relays are busy (it asks for a login: %p)",
        async (asksForLogin) => {
            const relays = [makeRelay({ asksForLogin }), makeRelay({ asksForLogin })];
            const steps = countSteps();
            const { send, reachLimit } = makeNotifications();
            const failure = send("nostr", configOf(relays));
            await Promise.all(relays.map((relay) => untilMessages(relay, 1)));
            await reachLimit();
            expect(await failure).toBe(FAILED);
            await Promise.all(relays.map(({ closed }) => closed));
            await settle();
            expect(steps()).toEqual([2, 2, 0]);
            expect(relays.map(({ messages }) => messages)).toEqual([["EVENT"], ["EVENT"]]);
        }
    );

    test("publishes nothing to a relay that lets it in only after the limit", async () => {
        const open = Promise.withResolvers<void>();
        const relay = makeRelay({ whenOpen: open.promise });
        const steps = countSteps();
        const { send, reachLimit } = makeNotifications();
        const failure = send("nostr", configOf([relay]));
        await relay.reached;
        await reachLimit();
        expect(await failure).toBe(FAILED);
        // The limit ends the connection. It does not wait for the relay.
        await relay.givenUp;
        open.resolve();
        await settle();
        expect(steps()).toEqual([1, 0, 0]);
        expect(relay.messages).toEqual([]);
    });

    test("gives up a relay that does not let it in", async () => {
        const relay = makeRelay({ whenOpen: Promise.withResolvers<void>().promise });
        const { send, pass } = makeNotifications();
        const failure = send("nostr", configOf([relay]));
        await relay.reached;
        await pass("30 seconds");
        expect(await failure).toBe("Error: A relay did not answer in time");
        await relay.givenUp;
    });

    test.each(["wss://", "wss://relay test", ""])("refuses the relay address %p", async (address) => {
        const { send } = makeNotifications();
        expect(await send("nostr", configOf([{ address }]))).toBe("Error: The address of a relay is not valid");
    });

    test("uses the other relays if one is not reached or has no valid address", async () => {
        const refusing = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: () => new Response("", { status: 503 }),
        });
        cleanups.push(() => refusing.stop(true));
        const relay = makeRelay();
        const { send } = makeNotifications();
        const failing = [{ address: `ws://127.0.0.1:${refusing.port}` }, { address: "wss://" }];
        const result = send("nostr", configOf([...failing, relay]));
        for (const index of [0, 1]) {
            await untilMessages(relay, index + 1);
            relay.answers[index](true);
        }
        expect(await result).toBe("1/3 relays connected.");
    });

    test("does not wait for a relay that hangs before it uses the others", async () => {
        const hanging = makeRelay({ whenOpen: Promise.withResolvers<void>().promise });
        const relay = makeRelay();
        const { send, pass } = makeNotifications();
        const result = send("nostr", configOf([hanging, relay]));
        for (const index of [0, 1]) {
            await untilMessages(relay, index + 1);
            relay.answers[index](true);
        }
        await relay.closed;
        await hanging.reached;
        await pass("30 seconds");
        expect(await result).toBe("1/2 relays connected.");
    });

    test("uses every relay when nothing stops it, and writes no notice to the console", async () => {
        const consoles = (["debug", "log", "info", "warn", "error"] as const).map((method) => spyOn(console, method));
        cleanups.push(() => {
            for (const spy of consoles) {
                spy.mockRestore();
            }
        });
        const relays = [makeRelay(), makeRelay()];
        const { send } = makeNotifications();
        const result = send("nostr", configOf(relays));
        for (const relay of relays) {
            await untilMessages(relay, 1);
            relay.answers[0](true);
            await untilMessages(relay, 2);
            relay.answers[1](true);
            await relay.closed;
        }
        expect(await result).toBe("2/2 relays connected.");
        expect(consoles.flatMap(({ mock }) => mock.calls)).toEqual([]);
    });
});
