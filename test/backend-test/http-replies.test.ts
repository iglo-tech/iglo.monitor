import { expect, test } from "bun:test";
import { once } from "node:events";
import net from "node:net";
import * as Effect from "effect/Effect";
import { finishReplies } from "@/server/http-replies";

const SIZE = 30_000_000;
const LONG = 60_000;

/** Every request waits for `release`. */
function serve() {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { promise: arrived, resolve: arrive } = Promise.withResolvers<void>();
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async () => {
            arrive();
            await held;
            return new Response(new Uint8Array(SIZE));
        },
    });
    return {
        server,
        arrived,
        finishWork: async () => release(),
        [Symbol.asyncDispose]: () => server.stop(true),
    };
}

async function connect(port: number | undefined, sent: string) {
    const socket = net.connect(Number(port), "127.0.0.1");
    await once(socket, "connect");
    socket.write(sent);
    return socket;
}

const request = (port: number | undefined) => connect(port, "GET / HTTP/1.1\r\nHost: test\r\n\r\n");

test(
    "a slow client gets the whole reply",
    async () => {
        await using http = serve();
        const socket = await request(http.server.port);
        // From here on, because the connection can close before `finishReplies` returns.
        const closed = once(socket, "close");
        const received: Array<Buffer> = [];
        socket.on("data", (data) => {
            received.push(data);
            socket.pause();
            setTimeout(() => socket.resume(), 1);
        });
        await http.arrived;

        expect(await Effect.runPromise(finishReplies(http.server, http.finishWork, LONG))).toBe(true);
        await http.server.stop(true);
        await closed;

        const reply = Buffer.concat(received);
        expect(reply.length - reply.indexOf("\r\n\r\n") - 4).toBe(SIZE);
    },
    LONG
);

test("a client that never reads is given up after the limit", async () => {
    await using http = serve();
    const socket = await request(http.server.port);
    socket.pause();
    await http.arrived;

    expect(await Effect.runPromise(finishReplies(http.server, http.finishWork, 200))).toBe(false);
    await http.server.stop(true);
    socket.destroy();
});

test("a connection that waits for its next request does not count", async () => {
    using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const socket = await request(server.port);
    await once(socket, "data");

    expect(await Effect.runPromise(finishReplies(server, () => Promise.resolve(), LONG))).toBe(true);
    socket.destroy();
});

test("a connection that has sent half of its headers does not count", async () => {
    using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const socket = await connect(server.port, "GET / HTTP/1.1\r\nHost: test\r\n");
    // The server takes connections in order, so it has the first one when it answers this.
    await (await fetch(server.url)).text();

    expect(await Effect.runPromise(finishReplies(server, () => Promise.resolve(), LONG))).toBe(true);
    socket.destroy();
});

test("a request that comes during the work is refused", async () => {
    await using http = serve();
    const socket = await request(http.server.port);
    socket.resume();
    await http.arrived;

    const late = async () => {
        const result = await fetch(http.server.url).then(
            () => "answered",
            () => "refused"
        );
        expect(result).toBe("refused");
        await http.finishWork();
    };
    expect(await Effect.runPromise(finishReplies(http.server, late, LONG))).toBe(true);
    socket.destroy();
});

test("without a listener it only finishes the work", async () => {
    let finished = false;
    const work = () => {
        finished = true;
        return Promise.resolve();
    };

    expect(await Effect.runPromise(finishReplies(undefined, work, LONG))).toBe(true);
    expect(finished).toBe(true);
});
