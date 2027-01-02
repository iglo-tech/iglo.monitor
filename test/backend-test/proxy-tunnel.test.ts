import { until } from "@/../test/integration-test/contracts/harness";
import { RecordingProxy } from "@/../test/integration-test/contracts/recording-proxy";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { openProxyTunnel } from "@/server/proxy-tunnel";
import { inspectRemoteCertificate } from "@/server/tls-cert";

const fixtures = path.join(import.meta.dirname, "../integration-test/contracts/fixtures");
const read = (name: string) => ({
    cert: fs.readFileSync(path.join(fixtures, `${name}.crt`), "utf8"),
    key: fs.readFileSync(path.join(fixtures, `${name}.key`), "utf8"),
});
/** One certificate is valid for `localhost` only and one for `127.0.0.1` only. Both are trusted. */
const certificates = { name: read("proxy-name"), address: read("proxy-address") };

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-proxy-tunnel-"));
const trusted = path.join(directory, "trusted.crt");
beforeAll(() => fs.writeFileSync(trusted, certificates.name.cert + certificates.address.cert));
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

/** Reads the certificate of `target` through an HTTPS proxy, in a process that checks certificates. */
async function inspect(
    host: string,
    proxyCertificate: keyof typeof certificates,
    target: string,
    siteCertificate: keyof typeof certificates
) {
    const site = { hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") };
    const secure = Bun.serve({ ...site, tls: certificates[siteCertificate] });
    const plain = Bun.serve(site);
    const proxy = new RecordingProxy("https", { secure, plain }, certificates[proxyCertificate]);
    const port = await proxy.listen();
    const child = Bun.spawn(
        [process.execPath, path.join(import.meta.dirname, "proxy-tunnel-client.ts"), host, String(port), target],
        { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: trusted }, stdout: "pipe", stderr: "inherit" }
    );
    const output = await new Response(child.stdout).text();
    proxy.stop();
    await Promise.all([secure.stop(true), plain.stop(true)]);
    const result: unknown = JSON.parse(output.slice(output.lastIndexOf("\n") + 1));
    return { result, requests: proxy.requests };
}

test.each([
    ["localhost", "name", "localhost", "name", true],
    ["localhost", "name", "other.test", "name", false],
    // The address of the site is neither the host of the proxy nor `localhost`.
    ["localhost", "name", "127.0.0.1", "address", true],
    ["localhost", "name", "127.0.0.1", "name", false],
    ["127.0.0.1", "address", "192.0.2.1", "address", false],
] as const)(
    "an HTTPS proxy at %s with a certificate for its %s opens a tunnel to %s, which has one for its %s",
    async (host, proxyCertificate, target, siteCertificate, valid) => {
        const { result, requests } = await inspect(host, proxyCertificate, target, siteCertificate);
        expect(result).toMatchObject({ inspected: { valid } });
        expect(requests).toEqual([`CONNECT ${target}:443 true`]);
    },
    30_000
);

test.each([
    ["localhost", "address", "127.0.0.1"],
    ["127.0.0.1", "name", "localhost"],
] as const)(
    "an HTTPS proxy at %s with a certificate for the target only gets no credentials",
    async (host, proxyCertificate, target) => {
        const { result, requests } = await inspect(host, proxyCertificate, target, "name");
        expect(result).toEqual({ error: expect.stringMatching(/certificate|altname/i) });
        expect(requests).toEqual([]);
    },
    30_000
);

test("a site that keeps sending does not keep the connection of the inspection open", async () => {
    let opened = 0;
    let closed = 0;
    const server = tls.createServer({ ...certificates.name, allowHalfOpen: true }, (socket) => {
        opened++;
        const sending = setInterval(() => socket.write("x"), 20);
        socket.on("error", () => socket.destroy());
        socket.on("close", () => {
            clearInterval(sending);
            closed++;
        });
    });
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    expect(await Effect.runPromise(inspectRemoteCertificate("localhost", port, 1000))).toMatchObject({
        certInfo: expect.anything(),
    });
    await until(() => opened === 1 && closed === 1, "the connection stays open");
    server.close();
}, 30_000);

/** A proxy that gives `answer` to each request and leaves the connection open. */
async function openEndedProxy(answer: string) {
    const connections: Array<net.Socket> = [];
    let closed = 0;
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        connections.push(socket);
        socket.on("error", () => socket.destroy());
        socket.on("end", () => socket.destroy());
        socket.on("close", () => closed++);
        socket.once("data", () => socket.write(answer));
    });
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    return {
        proxy: {
            protocol: "http",
            host: "127.0.0.1",
            port: typeof address === "object" && address !== null ? address.port : 0,
            auth: false,
            username: null,
            password: null,
        },
        opened: () => connections.length,
        closed: () => closed,
        [Symbol.dispose]: () => {
            for (const socket of connections) {
                socket.destroy();
            }
            server.close();
        },
    };
}

const isRequest = (value: unknown): value is http.ClientRequest =>
    typeof value === "object" && value !== null && "prependOnceListener" in value;

const OPENED = "HTTP/1.1 200 Connection established\r\n\r\n";

test.each(["before", "after"] as const)(
    "a caller that is interrupted just %s the tunnel opens leaves no connection",
    async (moment) => {
        using server = await openEndedProxy(OPENED);
        using requests = spyOn(http, "request");
        const fiber = Effect.runFork(
            Effect.scoped(Effect.andThen(openProxyTunnel(server.proxy, "site.test:443", 10_000), Effect.never))
        );
        let interrupted = false;
        const interrupt = () => {
            interrupted = true;
            fiber.interruptUnsafe();
        };
        const request: unknown = requests.mock.results[0]?.value;
        if (!isRequest(request)) {
            throw new TypeError("no request was made");
        }
        if (moment === "before") {
            request.prependOnceListener("connect", interrupt);
        } else {
            request.once("connect", interrupt);
        }
        const exit = await Effect.runPromise(Fiber.await(fiber));
        expect(interrupted).toBe(true);
        expect(Exit.isSuccess(exit)).toBe(false);
        await until(() => server.opened() === 1 && server.closed() === 1, "the connection stays open");
    }
);

test.each([
    ["does not answer", "", "The proxy did not answer in time"],
    ["refuses", "HTTP/1.1 407 Proxy Authentication Required\r\n\r\n", "The proxy refused the connection (HTTP 407)"],
])("no connection is left to a proxy that %s", async (_name, answer, message) => {
    using server = await openEndedProxy(answer);
    const error = await Effect.runPromise(
        Effect.scoped(Effect.flip(openProxyTunnel(server.proxy, "site.test:443", 300)))
    );
    expect(error.message).toBe(message);
    await until(() => server.opened() === 1 && server.closed() === 1, "the connection stays open");
});

test("a tunnel that opened stays open for the caller", async () => {
    using server = await openEndedProxy(OPENED);
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tunnel = yield* openProxyTunnel(server.proxy, "site.test:443", 300);
                yield* Effect.sleep(600);
                expect([tunnel.destroyed, server.closed()]).toEqual([false, 0]);
            })
        )
    );
    await until(() => server.closed() === 1, "the connection stays open");
});
