import { afterEach, describe, expect, test } from "bun:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import { errorMessage } from "@/server/services/error-message";
import { layerLoggingWith } from "@/server/services/logging";
import {
    checkSameClient,
    legacyRequest,
    onNotice as onKnownNotice,
    onRequest as onKnownRequest,
    RequestRefused,
} from "@/server/socket-session";
import { anyEvent } from "@/../test/backend-test/any-event";

const { onNotice, onOpenRequest, onRequest } = anyEvent;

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

const args = Schema.Tuple([Schema.String]);
const ask = { event: "ask", args };
const notice = { event: "ask", args, module: "asked" };
const refuse = () => Effect.fail(new RequestRefused({ message: "No." }));

const marked = () => Object.assign(new Error("goneKey"), { msgi18n: true });
const flagged = () => Effect.fail(new RequestRefused({ message: "goneKey", msgi18n: true }));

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

    test("answers a refusal in the words of the event, also before the login", async () => {
        for (const userID of [null, 1]) {
            const { runtime, socket, request } = start(userID);
            onRequest(runtime, socket, { ...ask, refusal: () => ({ ok: false }) }, refuse);
            expect(await request("value")).toEqual([[{ ok: false }]]);
        }
    });

    test("finds the function for the reply if the last argument is left out", async () => {
        const { runtime, socket, request } = start();
        const optional = Schema.Tuple([Schema.String, Schema.optionalKey(Schema.Boolean)]);
        onRequest(runtime, socket, { event: "ask", args: optional, isLastOptional: true }, (_userID, sent) =>
            Effect.succeed({ sent })
        );
        expect(await request("value")).toEqual([[{ ok: true, sent: ["value"] }]]);
        expect(await request("value", true)).toEqual([[{ ok: true, sent: ["value", true] }]]);
        expect(await request("value", "yes")).toEqual([[{ ok: false, msg: "Invalid arguments." }]]);
    });

    test("does the rest after the reply, unless the event is refused or has no reply", async () => {
        const { runtime, socket, send } = start();
        const steps: Array<unknown> = [];
        const afterReply = (userID: number, [value]: readonly [string]) =>
            Effect.sync(() => steps.push(`after ${value} of ${userID}`));
        onRequest(runtime, socket, { ...ask, afterReply }, (_userID, [value]) =>
            value === "refused" ? refuse() : Effect.sync(() => ({ step: steps.push("work") }))
        );
        const reply = ({ ok }: { ok: boolean }) => steps.push(ok);
        await send("value", reply);
        await send("refused", reply);
        expect(steps.splice(0)).toEqual(["work", true, "after value of 1", false]);
        const failure = await send("value").then(() => null, String);
        expect(failure).toContain("There is no function for the reply to ask");
        expect(steps).toEqual(["work"]);
    });

    test("logs what fails after the reply, without the text of the error", async () => {
        const { runtime, socket, logs, request } = start();
        const failure = legacyRequest(() => Promise.reject(new TypeError("private")));
        onRequest(runtime, socket, { ...ask, afterReply: () => failure }, () => Effect.succeed({}));
        expect(await request("value")).toEqual([[{ ok: true }]]);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain(
            "ask was carried out, but not everything after its reply: TypeError, its text is hidden."
        );
        expect(logs[0]).not.toContain("private");
    });

    test("marks a message that is a key of the translations", async () => {
        for (const fail of [flagged, () => legacyRequest(() => Promise.reject(marked()))]) {
            const { runtime, socket, request } = start();
            onRequest(runtime, socket, ask, fail);
            expect(await request("value")).toStrictEqual([[{ ok: false, msg: "goneKey", msgi18n: true }]]);
        }
        const { runtime, socket, request } = start();
        onRequest(runtime, socket, ask, refuse);
        expect(await request("value")).toStrictEqual([[{ ok: false, msg: "No." }]]);
    });

    test("does nothing for a client that is not logged in", async () => {
        const { runtime, socket, request } = start(null);
        let runs = 0;
        onRequest(runtime, socket, ask, () => Effect.sync(() => ({ runs: (runs += 1) })));
        expect(await request("value")).toEqual([[{ ok: false, msg: "You are not logged in." }]]);
        expect(runs).toBe(0);
    });

    test("refuses other arguments before its work, but only after the login", async () => {
        for (const [userID, invalid, msg] of [
            [1, undefined, "Invalid arguments."],
            [1, "Unknown value.", "Unknown value."],
            [null, undefined, "You are not logged in."],
        ] as const) {
            const { runtime, socket, request } = start(userID);
            let runs = 0;
            onRequest(runtime, socket, { ...ask, invalid }, () => Effect.sync(() => ({ runs: (runs += 1) })));
            for (const value of [null, 1, {}, ["value"]]) {
                expect(await request(value)).toEqual([[{ ok: false, msg }]]);
            }
            expect(runs).toBe(0);
        }
    });

    test("cannot be registered without a schema", () => {
        const { runtime, socket } = start();
        const register = () => {
            // @ts-expect-error -- The arguments of an event must have a schema.
            onKnownRequest(runtime, socket, { event: "getTags" }, () => Effect.succeed({ tags: [] }));
            // @ts-expect-error -- The same for an event without a reply.
            onKnownNotice(runtime, socket, { event: "cloudflared_join", module: "asked" }, () => Effect.void);
        };
        expect(register).toBeFunction();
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
        for (const sent of [["value"], [], ["value", "secret"]]) {
            const error: unknown = await send(...sent).catch((error_: unknown) => error_);
            expect(error).toMatchObject({ message: "There is no function for the reply to ask" });
        }
        expect(runs).toBe(2);
    });

    test("finds the function for the reply only right after its own arguments", async () => {
        const { runtime, socket, request } = start();
        let runs = 0;
        onRequest(runtime, socket, ask, () => Effect.sync(() => ({ runs: (runs += 1) })));
        const error: unknown = await request("value", "extra").catch((error_: unknown) => error_);
        expect(error).toMatchObject({ message: "There is no function for the reply to ask" });
        expect(runs).toBe(1);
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
        onNotice(runtime, socket, notice, (userID, [value]) => Effect.sync(() => seen.push([userID, value])));
        await send("value");
        expect(seen).toEqual([[1, "value"]]);
        expect(logs).toEqual([]);
    });

    test("logs that its arguments are invalid, and does no work", async () => {
        const { runtime, socket, send, logs } = start();
        let runs = 0;
        onNotice(runtime, socket, notice, () => Effect.sync(() => (runs += 1)));
        await send(null);
        await send();
        expect(logs).toEqual(["asked warn Invalid arguments.", "asked warn Invalid arguments."]);
        expect(runs).toBe(0);
    });

    test("logs an error, also that the client is not logged in", async () => {
        for (const [userID, message] of [
            [1, "No."],
            [null, "You are not logged in."],
        ] as const) {
            const { runtime, socket, send, logs } = start(userID);
            onNotice(runtime, socket, notice, refuse);
            await send("value");
            expect(logs).toEqual([`asked warn ${message}`]);
        }
    });
});

describe("an event that needs no login", () => {
    test("answers with exactly what its work returns, for a client that is not logged in", async () => {
        const { runtime, socket, request } = start(null);
        onOpenRequest(runtime, socket, { event: "ask", count: 1 }, ([value]) =>
            Answers.useSync(({ text }) => [value, text])
        );
        expect(await request("value")).toEqual([[["value", "answer"]]]);
        expect(await request(null)).toEqual([[[null, "answer"]]]);
    });

    test("does its work without a function for the reply, then fails", async () => {
        const { runtime, socket, send } = start(null);
        const done: Array<unknown> = [];
        onOpenRequest(runtime, socket, { event: "ask", count: 1 }, (sent) => Effect.sync(() => done.push(sent)));
        expect(await send("value").catch(errorMessage)).toBe("There is no function for the reply to ask");
        expect(done).toEqual([["value"]]);
    });
});

test.each([
    [{ userID: 1, connected: true }, true],
    [{ userID: 2, connected: true }, false],
    [{ userID: null, connected: true }, false],
    [{ userID: 1, connected: false }, false],
])("work that waited goes on only for the same client: %p", async (socket, isSame) => {
    expect(await Effect.runPromise(Effect.isSuccess(checkSameClient(socket, 1)))).toBe(isSame);
});
