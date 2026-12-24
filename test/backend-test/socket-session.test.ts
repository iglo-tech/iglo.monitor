import { afterEach, describe, expect, test } from "bun:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { layerLoggingWith } from "@/server/services/logging";
import { legacyRequest, onNotice, onRequest, RequestRefused } from "@/server/socket-session";

class Answers extends Context.Service<Answers, { readonly text: string }>()("test/Answers") {}

const disposals: Array<() => Promise<void>> = [];

afterEach(async () => {
    for (const dispose of disposals.splice(0)) {
        await dispose();
    }
});

function start(userID: number | null = 1) {
    const logs: Array<string> = [];
    const logging = layerLoggingWith((name, level, ...parts) => logs.push([name, level, ...parts].join(" ")));
    const runtime = ManagedRuntime.make(Layer.mergeAll(Layer.succeed(Answers, { text: "answer" }), logging));
    disposals.push(() => runtime.dispose());
    const listeners = new Map<string, (...args: Array<unknown>) => Promise<void>>();
    const socket = {
        userID,
        on: (event: string, listener: (...args: Array<unknown>) => Promise<void>) => {
            listeners.set(event, listener);
        },
    };
    const send = async (...args: Array<unknown>) => listeners.get("ask")?.(...args);
    /** Sends the event with a function for the reply, and returns what that function got. */
    async function request(...args: Array<unknown>) {
        const replies: Array<unknown> = [];
        await send(...args, (...reply: Array<unknown>) => replies.push(reply));
        return replies;
    }
    return { runtime, socket, logs, send, request };
}

const ask = { event: "ask", argumentCount: 1 };
const notice = { event: "ask", module: "asked" };
const refuse = () => Effect.fail(new RequestRefused({ message: "No." }));

describe("an event with a reply", () => {
    test("answers with the result of its work", async () => {
        const { runtime, socket, request } = start();
        onRequest(runtime, socket, ask, (userID, [value]) => Answers.useSync(({ text }) => ({ userID, value, text })));
        expect(await request("value")).toEqual([[{ ok: true, userID: 1, value: "value", text: "answer" }]]);
    });

    test("answers with the message of an error, also of older code", async () => {
        const errors = [
            refuse,
            () => legacyRequest(() => Promise.reject(new Error("No."))),
            () =>
                legacyRequest(() => {
                    throw new Error("No.");
                }),
        ];
        for (const fail of errors) {
            const { runtime, socket, request } = start();
            onRequest(runtime, socket, ask, fail);
            expect(await request("value")).toEqual([[{ ok: false, msg: "No." }]]);
        }
    });

    test("does nothing for a client that is not logged in", async () => {
        const { runtime, socket, request } = start(null);
        let runs = 0;
        onRequest(runtime, socket, ask, () => Effect.sync(() => ({ runs: (runs += 1) })));
        expect(await request("value")).toEqual([[{ ok: false, msg: "You are not logged in." }]]);
        expect(runs).toBe(0);
    });

    test("keeps the account that it started with", async () => {
        const { runtime, socket, request } = start();
        onRequest(runtime, socket, ask, (userID) => Effect.as(Effect.sleep("5 millis"), { userID }));
        const replies = request("value");
        socket.userID = 2;
        expect(await replies).toEqual([[{ ok: true, userID: 1 }]]);
    });

    test("does its work without a function for the reply, and then fails", async () => {
        const { runtime, socket, send } = start();
        let runs = 0;
        onRequest(runtime, socket, ask, () => Effect.sync(() => ({ runs: (runs += 1) })));
        for (const args of [["value"], [], ["value", "secret"]]) {
            const error: unknown = await send(...args).catch((error_: unknown) => error_);
            expect(error).toMatchObject({ message: "There is no function for the reply to ask" });
        }
        expect(runs).toBe(3);
    });

    test("fails without a reply if its code has a bug", async () => {
        const { runtime, socket, request } = start();
        onRequest(runtime, socket, ask, () => Effect.die(new Error("bug")));
        const error: unknown = await request("value").catch((error_: unknown) => error_);
        expect(error).toMatchObject({ message: "bug" });
    });
});

describe("an event without a reply", () => {
    test("does its work", async () => {
        const { runtime, socket, send, logs } = start();
        const seen: Array<unknown> = [];
        onNotice(runtime, socket, notice, (userID, args) => Effect.sync(() => seen.push([userID, ...args])));
        await send("value");
        expect(seen).toEqual([[1, "value"]]);
        expect(logs).toEqual([]);
    });

    test("logs an error, also that the client is not logged in", async () => {
        for (const [userID, message] of [
            [1, "No."],
            [null, "You are not logged in."],
        ] as const) {
            const { runtime, socket, send, logs } = start(userID);
            onNotice(runtime, socket, notice, refuse);
            await send();
            expect(logs).toEqual([`asked warn ${message}`]);
        }
    });
});
