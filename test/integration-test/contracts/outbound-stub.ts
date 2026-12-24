import fs from "node:fs";
import path from "node:path";
import type { Socket } from "bun";

const fixtures = path.join(import.meta.dirname, "fixtures");

export const stubCertificate = {
    key: fs.readFileSync(path.join(fixtures, "stub.key"), "utf8"),
    cert: fs.readFileSync(path.join(fixtures, "stub.crt"), "utf8"),
};

export type OutboundRequest = {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: string;
};

const updateCheck = "https://api.github.com/repos/iglo-tech/iglo.monitor/releases/latest";

type Tunnel = { upstream: Promise<Socket> | null };

/**
 * Stands in for the internet. The server under test gets it as its HTTP(S) proxy, so every outbound
 * request, whatever its host, ends here. No test reaches a real service. All requests are recorded but
 * the update check, which the server sends at a time of its own.
 */
export class OutboundStub {
    readonly requests: Array<OutboundRequest> = [];
    respond: (request: OutboundRequest) => Response | Promise<Response> = () => new Response("", { status: 503 });

    /** Without it, the stub closes every connection before it answers. */
    isReachable = true;

    readonly #https = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: stubCertificate,
        fetch: (request) => this.#record(request),
    });
    readonly #http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.#record(request) });
    readonly #proxy = Bun.listen<Tunnel>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
            open(client) {
                client.data = { upstream: null };
            },
            data: (client, chunk) => this.#forward(client, Buffer.from(chunk)),
            async close(client) {
                (await client.data.upstream)?.end();
            },
        },
    });

    get proxyUrl() {
        return `http://127.0.0.1:${this.#proxy.port}`;
    }

    stop() {
        this.#proxy.stop(true);
        return Promise.all([this.#https.stop(true), this.#http.stop(true)]);
    }

    async #record(request: Request) {
        if (request.url === updateCheck) {
            return new Response("", { status: 404 });
        }
        const recorded = {
            method: request.method,
            url: request.url,
            headers: Object.fromEntries(request.headers),
            body: await request.text(),
        };
        this.requests.push(recorded);
        return this.respond(recorded);
    }

    async #forward(client: Socket<Tunnel>, chunk: Buffer) {
        if (!this.isReachable) {
            client.end();
            return;
        }
        if (client.data.upstream !== null) {
            (await client.data.upstream).write(chunk);
            return;
        }
        const isTunnel = chunk.toString("latin1").startsWith("CONNECT ");
        client.data.upstream = Bun.connect({
            hostname: "127.0.0.1",
            port: Number((isTunnel ? this.#https : this.#http).port),
            socket: {
                data(_upstream, reply) {
                    client.write(reply);
                },
                close() {
                    client.end();
                },
            },
        });
        const upstream = await client.data.upstream;
        if (isTunnel) {
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        } else {
            upstream.write(chunk);
        }
    }
}
