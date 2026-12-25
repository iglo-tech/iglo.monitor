import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { ContractServer, projectRoot, until } from "./harness";
import type { Client } from "./harness";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

type RequestOptions = Omit<BunFetchRequestInit, "headers"> & { headers?: Record<string, string> };

const get = (pathname: string, init: RequestOptions = {}) =>
    fetch(`${server.url}${pathname}`, {
        redirect: "manual",
        ...init,
        headers: { "Accept-Encoding": "identity", ...init.headers },
    });

const canConnect = (headers: Record<string, string>) =>
    server.connect(headers).then(
        (opened) => {
            opened.close();
            return true;
        },
        () => false
    );

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

describe("documents and files", () => {
    test("the root redirects to the dashboard", async () => {
        const response = await get("/");
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("/dashboard");
    });

    test("every page of the app is the same document, and nothing else is", async () => {
        const pages = [
            "/dashboard",
            "/dashboard/1",
            "/add",
            "/edit/1",
            "/clone/1",
            "/list",
            "/setup",
            "/maintenance",
            "/add-maintenance",
            "/maintenance/edit/1",
            "/maintenance/clone/1",
            "/settings",
            "/index.html",
            ...[
                "general",
                "appearance",
                "notifications",
                "reverse-proxy",
                "tags",
                "monitor-history",
                "docker-hosts",
                "remote-browsers",
                "security",
                "api-keys",
                "proxies",
                "about",
            ].map((page) => `/settings/${page}`),
        ];
        const document = await (await get("/dashboard")).text();
        expect(document).toContain('<div id="app">');
        for (const page of pages) {
            const response = await get(page);
            expect([page, response.status, response.headers.get("content-type")]).toEqual([
                page,
                200,
                "text/html; charset=utf-8",
            ]);
            expect(await response.text()).toBe(document);
        }
        const missing = [
            "/settings/unknown",
            "/nope",
            "/status",
            "/metrics",
            "/../package.json",
            "/%2e%2e%2fpackage.json",
        ];
        for (const page of [...missing, "/_e2e/take-sqlite-snapshot", "/_e2e/sqlite-snapshot-state", "/upload"]) {
            const response = await get(page);
            expect([page, response.status, await response.text()]).toEqual([page, 404, "Not found."]);
        }
        expect((await get("/dashboard", { method: "POST" })).status).toBe(404);
    });

    test("assets are served as they are, or precompressed for a client that accepts it", async () => {
        const [script] = new Bun.Glob("assets/*.js.br").scanSync({ cwd: path.join(projectRoot, "dist") });
        const pathname = `/${script.replace(".br", "")}`;
        const plain = await get(pathname);
        const body = Buffer.from(await plain.arrayBuffer());
        expect(plain.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
        expect(plain.headers.get("content-encoding")).toBeNull();
        expect(body.equals(fs.readFileSync(path.join(projectRoot, "dist", pathname)))).toBe(true);

        for (const [accepted, encoding, decode] of [["br, gzip", "br", brotliDecompressSync]] as const) {
            const response = await get(pathname, { headers: { "Accept-Encoding": accepted }, decompress: false });
            expect(response.headers.get("content-encoding")).toBe(encoding);
            expect(response.headers.get("vary")).toBe("Accept-Encoding");
            expect(decode(Buffer.from(await response.arrayBuffer())).equals(body)).toBe(true);
        }

        const head = await get(pathname, { method: "HEAD" });
        expect([head.status, await head.text()]).toEqual([200, ""]);
        expect((await get("/icon.svg")).headers.get("content-type")).toBe("image/svg+xml");
        expect((await get("/manifest.json")).headers.get("content-type")).toBe("application/json; charset=utf-8");
    });

    test("no response may be framed by another site", async () => {
        for (const page of ["/", "/dashboard", "/icon.svg", "/nope", "/api/push/unknown"]) {
            expect([page, (await get(page)).headers.get("x-frame-options")]).toEqual([page, "SAMEORIGIN"]);
        }
    });
});

describe("the WebSocket endpoint", () => {
    test("accepts its own origin or none, and refuses every other", async () => {
        const { host } = new URL(server.url);
        expect(await canConnect({})).toBe(true);
        expect(await canConnect({ Origin: `http://${host}` })).toBe(true);
        expect(await canConnect({ Origin: "http://evil.test" })).toBe(false);
        expect(await canConnect({ Origin: "not a url" })).toBe(false);
        const upgrade = { Connection: "Upgrade", Upgrade: "websocket", Origin: "http://evil.test" };
        const refused = await get("/ws", { headers: upgrade });
        expect([refused.status, await refused.text()]).toEqual([403, "WebSocket upgrade rejected."]);
    });

    test("trusts a forwarded host only when the proxy setting is on", async () => {
        const forwarded = { Origin: "https://monitor.test", "X-Forwarded-For": "monitor.test" };
        expect(await canConnect(forwarded)).toBe(false);
        await client.request("setSettings", { trustProxy: true }, "");
        expect(await canConnect(forwarded)).toBe(true);
        await client.request("setSettings", { trustProxy: false }, "");
        expect(await canConnect(forwarded)).toBe(false);
    });

    test("answers a malformed message with an error and stays open", async () => {
        const other = await server.connect();
        other.sendRaw("{");
        other.sendRaw(JSON.stringify({ type: "reply", id: "x" }));
        other.sendRaw(JSON.stringify({ type: "event" }));
        await until(() => other.errors.length === 3, "an error for each message");
        expect(other.errors.splice(0)).toEqual([
            { type: "error", message: "Invalid JSON WebSocket message" },
            { type: "error", id: "x", message: "Invalid WebSocket message envelope" },
            { type: "error", message: "Invalid WebSocket message envelope" },
        ]);
        // The second argument should be the callback, so the listener itself fails.
        const failed = other.track("getSettings", "no callback");
        await until(() => failed.length > 0, "an error for a listener that fails");
        expect(failed.map(({ envelope }) => envelope)).toEqual([
            { type: "error", message: "The server could not process the request. See the server log for details." },
        ]);
        const unknown = other.track("noSuchEvent");
        expect(await other.request("needSetup")).toBe(false);
        expect(unknown).toEqual([]);
        other.close();
    });
});
