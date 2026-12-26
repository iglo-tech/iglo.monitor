import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { MAX_MESSAGE_LENGTH } from "@/util/message-limit";
import { createNativeWebSocket } from "@/util/native-websocket-client";

interface Message {
    id?: string;
    event: string;
    args: Array<unknown>;
}

let server: Bun.Server<undefined>;
let received: Array<Message>;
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
    onMessage = reply;
    server = Bun.serve({
        port: 0,
        fetch: (request, bun) => (bun.upgrade(request) ? undefined : new Response("no")),
        websocket: {
            open: (socket) => {
                connections.push(socket);
            },
            message: (socket, data) => {
                const message: Message = JSON.parse(String(data));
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
