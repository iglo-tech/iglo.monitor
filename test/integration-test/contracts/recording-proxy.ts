import http from "node:http";
import https from "node:https";
import net from "node:net";
import { stubCertificate } from "./outbound-stub";

type Answer = "open" | "created" | "refuse" | "silent" | "mute";

/** An HTTP or HTTPS proxy that leads every tunnel to one site and every plain request to another. */
export class RecordingProxy {
    /** Method and target of each request, and whether it had the credentials `user` and `proxy-password`. */
    readonly requests: Array<string> = [];
    /** What happens to the next tunnels. Without an entry, a tunnel is opened. */
    answers: Array<Answer> = [];
    readonly open = new Set<net.Socket>();
    readonly #server: http.Server;

    constructor(
        protocol: "http" | "https",
        readonly sites: { secure: Bun.Server<undefined>; plain: Bun.Server<undefined> },
        certificate = stubCertificate
    ) {
        this.#server = protocol === "https" ? https.createServer(certificate) : http.createServer();
        this.#server.on("connection", (socket: net.Socket) => {
            this.open.add(socket);
            socket.on("close", () => this.open.delete(socket));
        });
        this.#server.on("request", (request: http.IncomingMessage, response: http.ServerResponse) => {
            void this.#forward(request, response);
        });
        this.#server.on("connect", (request: http.IncomingMessage, client: net.Socket) => {
            this.#tunnel(request, client);
        });
    }

    async listen() {
        await new Promise<void>((resolve) => {
            this.#server.listen(0, "127.0.0.1", resolve);
        });
        const address = this.#server.address();
        return typeof address === "object" && address !== null ? address.port : 0;
    }

    stop() {
        this.#server.close();
        for (const socket of this.open) {
            socket.destroy();
        }
    }

    #record({ method, url, headers }: http.IncomingMessage) {
        const expected = `Basic ${Buffer.from("user:proxy-password").toString("base64")}`;
        this.requests.push(`${method} ${url} ${headers["proxy-authorization"] === expected}`);
    }

    async #forward(request: http.IncomingMessage, response: http.ServerResponse) {
        this.#record(request);
        const { pathname } = new URL(request.url ?? "");
        const reply = await fetch(new URL(pathname, this.sites.plain.url), { method: request.method });
        response.writeHead(reply.status, { "Content-Type": "application/json" });
        response.end(await reply.text());
    }

    #tunnel(request: http.IncomingMessage, client: net.Socket) {
        this.#record(request);
        client.on("error", () => client.destroy());
        // The server leaves a tunnel half open otherwise.
        client.on("end", () => client.end());
        const answer = this.answers.shift() ?? "open";
        if (answer === "refuse") {
            client.end("HTTP/1.1 407 Wrong proxy-password\r\n\r\n");
        } else if (answer === "open" || answer === "created") {
            const upstream = net.connect(Number(this.sites.secure.port), "127.0.0.1", () => {
                client.write(`HTTP/1.1 ${answer === "open" ? "200 OK" : "201 Created"}\r\n\r\n`);
                upstream.pipe(client);
                client.pipe(upstream);
            });
            upstream.on("error", () => client.destroy());
        } else {
            if (answer === "mute") {
                client.write("HTTP/1.1 200 OK\r\n\r\n");
            }
            client.resume();
        }
    }
}
