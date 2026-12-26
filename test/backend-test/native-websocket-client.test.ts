import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { MAX_FRAME_LENGTH, MAX_MESSAGE_LENGTH } from "@/util/message-limit";
import { createNativeWebSocket } from "@/util/native-websocket-client";

interface Message {
    id?: string;
    event: string;
    args: Array<unknown>;
}

let server: Bun.Server<undefined>;
let received: Array<Message>;
/** The parts of a message that is not complete. */
let pieces: Array<Buffer>;
let connections: Array<Bun.ServerWebSocket<undefined>>;
/** What the server does with each message. */
let onMessage: (socket: Bun.ServerWebSocket<undefined>, message: Message) => void;
let client: ReturnType<typeof createNativeWebSocket>;

const nextEvent = (event: string) =>
    new Promise<void>((resolve) => {
        client.on(event, () => resolve());
    });

const reply: typeof onMessage = (socket, { id, args }) => {
    socket.send(JSON.stringify({ type: "reply", id, args: [{ ok: true, args }] }));
};

beforeEach(async () => {
    received = [];
    connections = [];
    pieces = [];
    onMessage = reply;
    server = Bun.serve({
        port: 0,
        fetch: (request, bun) => (bun.upgrade(request) ? undefined : new Response("no")),
        websocket: {
            open: (socket) => {
                connections.push(socket);
            },
            maxPayloadLength: MAX_FRAME_LENGTH,
            message: (socket, data) => {
                let text = String(data);
                if (typeof data !== "string") {
                    pieces.push(data.subarray(1));
                    if (data[0] === 1) {
                        return;
                    }
                    text = Buffer.concat(pieces.splice(0)).toString();
                }
                const message: Message = JSON.parse(text);
                received.push(message);
                onMessage(socket, message);
            },
        },
    });
    Object.assign(globalThis, { window: { location: { href: server.url.href } } });
    client = createNativeWebSocket();
    await nextEvent("connect");
});

afterEach(async () => {
    client.disconnect();
    await server.stop(true);
    Reflect.deleteProperty(globalThis, "window");
});

test("a request ends with the reply", async () => {
    expect(await client.request("save", ["a", null])).toEqual({ reply: { ok: true, args: ["a", null] } });
    expect(received).toEqual([expect.objectContaining({ event: "save", args: ["a", null] })]);
});

test("a protocol error ends a request, and is only logged without one", async () => {
    using logged = spyOn(console, "error").mockImplementation(() => {});
    onMessage = (socket, { id }) => {
        socket.send(JSON.stringify({ type: "error", message: "nobody asked" }));
        socket.send(JSON.stringify({ type: "error", id, message: "refused" }));
    };
    expect(await client.request("save", [])).toEqual({ reply: { ok: false, msg: "refused" } });
    expect(logged.mock.calls).toEqual([["WebSocket protocol error", "nobody asked"]]);
});

test("every open request ends when the connection is lost, and is not sent again", async () => {
    onMessage = (socket, { event }) => {
        if (event === "second") {
            socket.close();
        }
    };
    const kept: Array<unknown> = [];
    client.emit("kept", (answer: unknown) => kept.push(answer));
    const lost = await Promise.all([client.request("first", []), client.request("second", [])]);
    expect(lost).toEqual([{ lost: "unanswered" }, { lost: "unanswered" }]);

    // Nothing is sent without a connection, but an event without a form waits for the next one.
    expect(await client.request("offline", [])).toEqual({ lost: "unsent" });
    onMessage = reply;
    client.emit("queued", (answer: unknown) => kept.push(answer));
    await nextEvent("connect");
    expect(await client.request("again", [])).toEqual({ reply: { ok: true, args: [] } });
    expect(received.map(({ event }) => event)).toEqual(["kept", "first", "second", "queued", "again"]);
    expect(kept).toEqual([{ ok: true, args: [] }]);
    // The event that was sent before the loss does not wait for a reply any more.
    expect(client).toHaveProperty("callbacks.size", 0);
    expect(connections).toHaveLength(2);
});

test("a message that is too large is refused without sending it, and the connection stays", async () => {
    using logged = spyOn(console, "error").mockImplementation(() => {});
    const refused = { ok: false, msg: "messageTooLarge", msgi18n: true };
    // Each character takes two bytes.
    const long = "ą".repeat(MAX_MESSAGE_LENGTH / 2);

    expect(await client.request("save", [long])).toEqual({ reply: refused });
    const answer = Promise.withResolvers<unknown>();
    client.emit("save", long, answer.resolve);
    expect(await answer.promise).toEqual(refused);
    client.emit("nobody waits", long);
    expect(logged).toHaveBeenCalledTimes(3);

    const fitting = long.slice(0, -100);
    expect(await client.request("save", [fitting])).toEqual({ reply: { ok: true, args: [fitting] } });
    expect(received).toHaveLength(1);
    expect(connections).toHaveLength(1);
});

test("messages in pieces keep their order among the others", async () => {
    const texts = [
        "😀".repeat(MAX_FRAME_LENGTH),
        "short",
        "ą".repeat(MAX_FRAME_LENGTH),
        "x".repeat(MAX_FRAME_LENGTH - 100),
    ];
    await Promise.all(texts.map((text) => client.request("save", [text])));
    expect(received.map(({ args }) => args[0])).toEqual(texts);
    expect(connections).toHaveLength(1);
});

test("the client renews its connection without a word, but not while an event waits for its reply", async () => {
    const told: Array<string> = [];
    client.on("disconnect", () => told.push("disconnect"));
    client.on("connect_error", () => told.push("connect_error"));
    onMessage = (socket) => socket.send(JSON.stringify({ type: "renew" }));
    const waiting = client.request("slow", []);
    await Bun.sleep(100);
    expect(connections).toHaveLength(1);
    const [{ id } = {}] = received;
    connections[0]?.send(JSON.stringify({ type: "reply", id, args: ["done"] }));
    expect(await waiting).toEqual({ reply: "done" });

    onMessage = reply;
    connections[0]?.send(JSON.stringify({ type: "renew" }));
    await nextEvent("connect");
    expect(await client.request("save", ["a"])).toEqual({ reply: { ok: true, args: ["a"] } });
    expect(connections.map(({ readyState }) => readyState)).toEqual([WebSocket.CLOSED, WebSocket.OPEN]);
    expect(told).toEqual([]);
});
