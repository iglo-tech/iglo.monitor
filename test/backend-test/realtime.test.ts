import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Option from "effect/Option";
import { makeRealtime } from "@/../test/realtime";
import type { Connection } from "@/server/bun-websocket-server";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

const FAILED = "The server could not process the request. See the server log for details.";

let directory: string;
let store: SQLiteStore;
const disposals: Array<() => Promise<void>> = [];

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-realtime-"));
    store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
});

afterEach(async () => {
    for (const dispose of disposals.splice(0).reverse()) {
        await dispose();
    }
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

async function start(config?: Parameters<typeof makeRealtime>[1]) {
    const realtime = await makeRealtime(store, config);
    disposals.push(realtime.dispose);
    return realtime;
}

type Realtime = Awaited<ReturnType<typeof start>>;

/** The server side of a connection, without a network. */
function connection() {
    const sent: Array<unknown> = [];
    const ws: Connection = {
        data: { headers: {}, remoteAddress: "" },
        readyState: WebSocket.OPEN,
        send: (frame) => sent.push(JSON.parse(String(frame))),
        close: () => {},
    };
    return { ws, sent };
}

async function connect(realtime: Realtime) {
    const { ws, sent } = connection();
    await realtime.open(ws);
    const { socket } = ws.data;
    if (!socket) {
        throw new Error("The server did not create a socket");
    }
    return { ws, sent, socket, receive: (message: unknown) => realtime.receive(ws, JSON.stringify(message)) };
}

async function addressOf(realtime: Realtime, peer: string, headers: Record<string, string>) {
    const accepted = await realtime.accept(new Request("http://iglo-monitor.test/ws", { headers }), peer);
    return Option.getOrThrow(accepted).remoteAddress;
}

describe("a request to open a connection", () => {
    const forwarded = { "x-forwarded-for": "203.0.113.9, 198.51.100.7", "x-real-ip": "198.51.100.8" };

    test("has the address of the peer, and that of a proxy header only if the proxy is trusted", async () => {
        const realtime = await start();
        expect(await addressOf(realtime, "::ffff:127.0.0.1", forwarded)).toBe("127.0.0.1");
        expect(await addressOf(realtime, "", forwarded)).toBe("");
        await realtime.settings.set("trustProxy", true);
        expect(await addressOf(realtime, "127.0.0.1", forwarded)).toBe("203.0.113.9");
        expect(await addressOf(realtime, "127.0.0.1", { "x-real-ip": "198.51.100.8" })).toBe("198.51.100.8");
        expect(await addressOf(realtime, "::ffff:127.0.0.1", {})).toBe("127.0.0.1");
    });

    test("is refused for another path or origin", async () => {
        const realtime = await start();
        const isAccepted = async (url: string, headers: Record<string, string>, by = realtime) =>
            Option.isSome(await by.accept(new Request(url, { headers: { host: "own.test", ...headers } }), ""));
        const url = "http://own.test/ws";
        expect(await isAccepted("http://own.test/other", {})).toBe(false);
        expect(await isAccepted(url, {})).toBe(true);
        expect(await isAccepted(url, { origin: "https://own.test" })).toBe(true);
        expect(await isAccepted(url, { origin: "https://other.test", "x-forwarded-for": "other.test" })).toBe(false);
        expect(await isAccepted(url, { origin: "not a url" })).toBe(false);
        expect(realtime.logs.filter((line) => line.startsWith("auth"))).toEqual([
            "auth error Origin (https://other.test) does not match host (own.test), IP: ",
            "auth error Invalid origin url (not a url), IP: ",
        ]);
        const open = await start({ bypassWebSocketOriginCheck: true });
        expect(await isAccepted(url, { origin: "https://other.test" }, open)).toBe(true);
        await realtime.settings.set("trustProxy", true);
        const headers = { origin: "https://other.test", "x-forwarded-for": "other.test" };
        expect(await isAccepted(url, headers)).toBe(true);
    });
});

describe("a message", () => {
    test("runs its listener with a function for the reply only if it has an ID", async () => {
        const realtime = await start();
        const calls: Array<Array<unknown>> = [];
        realtime.adapter.initialize = (socket) => {
            socket.on("ask", (...args: Array<unknown>) => {
                calls.push(args);
            });
            socket.on("answer", (reply: (...values: Array<unknown>) => void) => reply("answer", 2));
        };
        const { sent, receive } = await connect(realtime);
        await receive({ type: "event", event: "ask", args: [1, null], id: "7" });
        await receive({ type: "event", event: "ask", args: [1] });
        await receive({ type: "event", event: "ask", args: "no list" });
        await receive({ type: "event", event: "answer", args: "no list", id: 8 });
        await receive({ type: "event", event: "answer", args: [], id: "10" });
        await receive({ type: "event", event: "unknown", args: [], id: "9" });
        expect(calls).toEqual([[1, null, expect.any(Function)], [1], []]);
        expect(sent).toEqual([
            { type: "reply", id: 8, args: ["answer", 2] },
            { type: "reply", id: "10", args: ["answer", 2] },
        ]);
    });

    test("that is invalid gets an error reply", async () => {
        const realtime = await start();
        const { ws, sent, receive } = await connect(realtime);
        await realtime.receive(ws, "{");
        await receive(null);
        await receive("text");
        await receive({ type: "reply", id: "1" });
        await receive({ type: "event", event: 5, id: "2" });
        const message = "Invalid WebSocket message envelope";
        expect(sent).toEqual([
            { type: "error", message: "Invalid JSON WebSocket message" },
            { type: "error", message },
            { type: "error", message },
            { type: "error", id: "1", message },
            { type: "error", id: "2", message },
        ]);
    });

    test("whose listener fails gets a fixed text, and the log says why", async () => {
        const realtime = await start();
        realtime.adapter.initialize = (socket) => {
            socket.on("throw", () => {
                throw new Error("no disk space");
            });
            socket.on("reject", () => Promise.reject(new Error("no memory")));
        };
        const { sent, receive } = await connect(realtime);
        await receive({ type: "event", event: "throw", args: [], id: "1" });
        await receive({ type: "event", event: "reject", args: [] });
        expect(sent).toEqual([
            { type: "error", id: "1", message: FAILED },
            { type: "error", message: FAILED },
        ]);
        expect(realtime.logs).toEqual([
            expect.stringMatching(/^socket error The event throw failed: no disk space\n\s+at /),
            expect.stringMatching(/^socket error The event reject failed: no memory\n\s+at /),
        ]);
    });
});

/** Listeners that end when the test says so. */
function holdListeners(realtime: Realtime, events: Array<string>) {
    const order: Array<string> = [];
    const releases = new Map(events.map((event) => [event, Promise.withResolvers<void>()]));
    realtime.adapter.initialize = (socket) => {
        for (const [event, { promise }] of releases) {
            socket.on(event, async () => {
                order.push(`${event} starts`);
                await promise;
                order.push(`${event} ends`);
            });
        }
    };
    return { order, release: (event: string) => releases.get(event)?.resolve() };
}

describe("the log of an event that fails", () => {
    const secret = "synthetic-Secret-1";
    const encoded = Buffer.from(secret).toString("base64");
    test.each([
        ["a text", [secret], `The value is "${secret}"`],
        ["an object", [{ login: { password: secret } }], `Refused: ${secret}`],
        ["a list in an object", [{ tokens: [["other"], [secret]] }], `Refused: ${secret.toUpperCase()}`],
        ["a name in an object", [{ [secret]: true }], `Unknown name ${secret}`],
        ["an escaped text", ['a"b'], String.raw`The value is "a\"b"`],
        ["an encoded text", [secret], `Refused: ${encoded}`],
        ["a short text", ["x7"], 'The value is "x7"'],
        ["one letter", ["q"], "The value is q"],
        ["a number", [123_456], "Wrong code 123456"],
        ["several lines", [`one\n    at ${secret}`], `The value is one\n    at ${secret}`],
        ["very many values", [Array.from({ length: 500_000 }, () => "z"), secret], "Something else"],
        ["a very long text", ["k".repeat(20_000)], "k".repeat(20_000)],
    ])("leaves out %s that the client sent", async (_name, args, message) => {
        const realtime = await start();
        realtime.adapter.initialize = (socket) => {
            socket.on("fail", () => {
                throw new Error(message);
            });
        };
        const { sent, receive } = await connect(realtime);
        await receive({ type: "event", event: "fail", args, id: "1" });
        expect(sent).toEqual([{ type: "error", id: "1", message: FAILED }]);
        expect(realtime.logs).toEqual([
            expect.stringMatching(/^socket error The event fail failed: The text of the error is hidden\.\n\s+at /),
        ]);
        expect(realtime.logs.join("\n")).not.toContain(message);
        expect(realtime.logs.join("\n")).not.toContain(secret);
    });

    test("leaves out a value that stands where the function for the reply belongs", async () => {
        const realtime = await start();
        realtime.adapter.initialize = (socket) => {
            socket.on("ask", (reply: () => void) => reply());
        };
        const { receive } = await connect(realtime);
        await receive({ type: "event", event: "ask", args: [secret] });
        expect(realtime.logs).toHaveLength(1);
        expect(realtime.logs[0]).toStartWith("socket error The event ask failed");
        expect(realtime.logs[0]).not.toContain(secret);
    });
});

test("unexpected failures of socket events are logged", async () => {
    const realtime = await start();
    const { ws } = connection();
    await realtime.open(ws);
    ws.send = () => {
        throw new Error("synthetic-Secret-1");
    };
    await realtime.receive(ws, "{");
    expect(realtime.logs).toEqual([
        expect.stringMatching(
            /^socket error A message failed unexpectedly\. The text of the error is hidden\.\n\s+at /
        ),
    ]);
    expect(realtime.logs[0]).not.toContain("synthetic-Secret-1");
});

describe("the database gate", () => {
    test.each(["clearEvents", "clearHeartbeats", "clearStatistics"])(
        "%s has the database for itself",
        async (clear) => {
            const realtime = await start();
            const { order, release } = holdListeners(realtime, ["one", "two", clear]);
            const { receive } = await connect(realtime);
            const work = [receive({ type: "event", event: "one" }), receive({ type: "event", event: clear })];
            await Bun.sleep(5);
            work.push(receive({ type: "event", event: "two" }));
            await Bun.sleep(5);
            expect(order).toEqual(["one starts"]);
            release("one");
            await Bun.sleep(5);
            expect(order).toEqual(["one starts", "one ends", `${clear} starts`]);
            release(clear);
            release("two");
            await Promise.all(work);
            expect(order.slice(3)).toEqual([`${clear} ends`, "two starts", "two ends"]);
        }
    );

    test("other events run side by side", async () => {
        const realtime = await start();
        const { order, release } = holdListeners(realtime, ["one", "two"]);
        const { receive } = await connect(realtime);
        const work = [receive({ type: "event", event: "one" }), receive({ type: "event", event: "two" })];
        await Bun.sleep(5);
        expect(order).toEqual(["one starts", "two starts"]);
        release("two");
        release("one");
        await Promise.all(work);
    });

    test("a new connection and maintenance wait for each other", async () => {
        const realtime = await start();
        const events: Array<string> = [];
        const [first, maintenance] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        let count = 0;
        realtime.adapter.initialize = async () => {
            count += 1;
            const name = `connection ${count}`;
            events.push(`${name} starts`);
            if (count === 1) {
                await first.promise;
            }
            events.push(`${name} ends`);
        };
        const work: Array<Promise<unknown>> = [realtime.open(connection().ws)];
        await Bun.sleep(5);
        work.push(
            realtime.gate.maintain(async () => {
                events.push("maintenance");
                await maintenance.promise;
            })
        );
        await Bun.sleep(5);
        expect(events).toEqual(["connection 1 starts"]);
        first.resolve();
        await Bun.sleep(5);
        work.push(realtime.open(connection().ws));
        await Bun.sleep(5);
        expect(events).toEqual(["connection 1 starts", "connection 1 ends", "maintenance"]);
        maintenance.resolve();
        await Promise.all(work);
        expect(events.slice(3)).toEqual(["connection 2 starts", "connection 2 ends"]);
    });

    test("the first message of a new connection waits for maintenance and gets its reply", async () => {
        const realtime = await start();
        realtime.adapter.initialize = (socket) => {
            socket.on("ask", (reply: (answer: string) => void) => reply("answer"));
        };
        const maintenance = Promise.withResolvers<void>();
        const maintained = realtime.gate.maintain(() => maintenance.promise);
        await Bun.sleep(5);
        const { ws, sent } = connection();
        const opened = realtime.open(ws);
        const received = realtime.receive(ws, JSON.stringify({ type: "event", event: "ask", args: [], id: "1" }));
        await Bun.sleep(5);
        expect(sent).toEqual([]);
        maintenance.resolve();
        await Promise.all([maintained, opened, received]);
        expect(sent).toEqual([{ type: "reply", id: "1", args: ["answer"] }]);
    });

    test("the end of the server waits for a listener that has started", async () => {
        const realtime = await makeRealtime(store);
        const { order, release } = holdListeners(realtime, ["one"]);
        const { receive } = await connect(realtime);
        const work = receive({ type: "event", event: "one" });
        await Bun.sleep(5);
        const finished = realtime.gate.finish().then(() => order.push("finished"));
        await Bun.sleep(5);
        expect(order).toEqual(["one starts"]);
        release("one");
        await Promise.all([work, finished]);
        expect(order).toEqual(["one starts", "one ends", "finished"]);
        await realtime.dispose();
    });
});

test("a connection that cannot be prepared is logged", async () => {
    const realtime = await start();
    realtime.adapter.initialize = () => Promise.reject(new Error("no database"));
    const { sent } = await connect(realtime);
    expect(sent).toEqual([]);
    expect(realtime.logs).toEqual([expect.stringMatching(/^socket error A new connection failed.*no database/s)]);
});

test("an event reaches the clients in the room, until they leave it or close", async () => {
    const { adapter, ...realtime } = await start();
    const clients = [
        await connect({ adapter, ...realtime }),
        await connect({ adapter, ...realtime }),
        await connect({ adapter, ...realtime }),
    ];
    const [one, two, three] = clients;
    const received = () => clients.map(({ sent }) => sent.splice(0).length);
    one.socket.join(1);
    two.socket.join(1);
    two.socket.join("tunnel");
    three.socket.join(2);
    adapter.to(1).emit("list", [1], true);
    expect(one.sent).toEqual([{ type: "event", event: "list", args: [[1], true] }]);
    expect(received()).toEqual([1, 1, 0]);

    one.socket.leave(1);
    adapter.to(1).emit("list");
    adapter.to("tunnel").emit("list");
    adapter.to(null).emit("list");
    expect(received()).toEqual([0, 2, 0]);

    let disconnects = 0;
    two.socket.on("disconnect", () => {
        disconnects += 1;
    });
    adapter.remove(two.ws);
    adapter.to(1).emit("list");
    adapter.to("tunnel").emit("list");
    expect(received()).toEqual([0, 0, 0]);
    expect(disconnects).toBe(1);
    expect([...adapter.rooms.keys()]).toEqual([one.socket.id, three.socket.id, 2]);
    expect([...adapter.sockets.sockets.values()]).toEqual([one.socket, three.socket]);
});

test("a connection that has closed does not join a room", async () => {
    const realtime = await start();
    const { adapter } = realtime;
    const { ws, socket } = await connect(realtime);
    adapter.remove(ws);
    socket.join(1);
    expect([...adapter.rooms.keys()]).toEqual([]);
    expect([...socket.rooms]).toEqual([]);
});
