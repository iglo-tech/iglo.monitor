import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { ContractServer, projectRoot } from "./harness";
import { sendRaw } from "./raw-request";

// Bun decides what happens to a method that it does not know and to a request that is not HTTP. The compiled binary has
// another version of Bun than the source server, so this suite leaves those answers out.

setDefaultTimeout(60_000);

const html = "text/html; charset=utf-8";
const text = "text/plain; charset=utf-8";
const svg = "image/svg+xml";
const notFound = { status: 404, type: text, body: "Not found." };

let server: ContractServer;
let page: string;
/** A file that also exists in Brotli, as its path in a URL. */
let script: string;

const fileOf = (pathname: string) => fs.readFileSync(path.join(projectRoot, "dist", pathname));
const file = (pathname: string, type: string) => ({ status: 200, type, body: fileOf(pathname).toString() });

const get = (pathname: string, headers: Record<string, string> = {}, method = "GET") =>
    fetch(`${server.url}${pathname}`, {
        method,
        redirect: "manual",
        decompress: false,
        headers: { "Accept-Encoding": "identity", ...headers },
    });

/** The answer to a path that `fetch` would change first. */
async function getRaw(pathname: string) {
    const { status, headers, body } = await sendRaw(server, [
        `GET ${pathname} HTTP/1.1`,
        "Host: monitor.test",
        "Connection: close",
    ]);
    return { status, type: headers.get("content-type"), body };
}

beforeAll(async () => {
    ({ server } = await ContractServer.startWithAdmin());
    page = await (await get("/dashboard")).text();
    const [compressed = ""] = new Bun.Glob("assets/*.js.br").scanSync({ cwd: path.join(projectRoot, "dist") });
    script = `/${compressed.replace(/\.br$/, "")}`;
});

afterAll(() => server?.dispose());

test("only GET and HEAD reach a page or a file", async () => {
    for (const pathname of ["/", "/dashboard", "/icon.svg", script, "/nope"]) {
        for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
            const response = await get(pathname, {}, method);
            expect([method, pathname, response.status, await response.text()]).toEqual([
                method,
                pathname,
                404,
                "Not found.",
            ]);
            expect(response.headers.get("allow")).toBeNull();
        }
    }
});

test("HEAD has the status and the type of GET, and no body", async () => {
    for (const pathname of ["/", "/dashboard", "/icon.svg", script, "/nope"]) {
        const [expected, head] = [await get(pathname), await get(pathname, {}, "HEAD")];
        for (const name of ["content-type", "location", "x-frame-options"]) {
            expect([pathname, name, head.headers.get(name)]).toEqual([pathname, name, expected.headers.get(name)]);
        }
        // Bun decides what it sends for a redirect, which has no content.
        if (expected.status !== 302) {
            expect([pathname, head.headers.get("content-length")]).toEqual([
                pathname,
                expected.headers.get("content-length"),
            ]);
        }
        expect([pathname, head.status, await head.text()]).toEqual([pathname, expected.status, ""]);
    }
    expect((await get("/dashboard", {}, "HEAD")).headers.get("content-length")).toBe(String(Buffer.byteLength(page)));

    const accepted = { "Accept-Encoding": "br" };
    const content = fileOf(`${script}.br`);
    for (const method of ["GET", "HEAD"]) {
        const response = await get(script, accepted, method);
        const { headers } = response;
        expect([method, headers.get("content-encoding"), headers.get("vary"), headers.get("content-length")]).toEqual([
            method,
            "br",
            "Accept-Encoding",
            String(content.length),
        ]);
        const body = Buffer.from(await response.arrayBuffer());
        expect(body.equals(method === "GET" ? content : Buffer.alloc(0))).toBe(true);
    }
});

test("the path of a page ignores case and one slash at the end, but is not decoded", async () => {
    const document = { status: 200, type: html, body: page };
    for (const pathname of ["/DASHBOARD", "/dashboard/", "/dashboard?tab=1", "/index.html/", "/empty", "/edit/%zz"]) {
        expect([pathname, await getRaw(pathname)]).toEqual([pathname, document]);
    }
    for (const pathname of ["//dashboard", "/dashboard//", "/dashboard/1/2", "/%64ashboard", "/dashboard%2f1"]) {
        expect([pathname, await getRaw(pathname)]).toEqual([pathname, notFound]);
    }
});

test("the path of a file is exact, and never leaves the frontend", async () => {
    for (const pathname of ["/icon.svg?v=1", "/./icon.svg", "/assets/../icon.svg", "/../../icon.svg"]) {
        expect([pathname, await getRaw(pathname)]).toEqual([pathname, file("icon.svg", svg)]);
    }
    const missing = [
        "/ICON.SVG",
        "/icon%2esvg",
        "/icon.svg/",
        "/.vite/manifest.json",
        "/constructor",
        "/toString",
        "//icon.svg",
        "/icon.svg.br",
        "/assets",
        "/assets/",
        "/nope.html",
        "/%zz",
        "/icon.svg%00",
        "/../package.json",
        "/..%2fpackage.json",
        "/..%5cpackage.json",
        "/%2e%2e%2fpackage.json",
        "/assets/..%2f..%2fpackage.json",
    ];
    for (const pathname of missing) {
        expect([pathname, await getRaw(pathname)]).toEqual([pathname, notFound]);
    }
});

test("a file is sent in Brotli to a client that names it, and otherwise as it is", async () => {
    const content = fileOf(script);
    for (const accepted of ["br", "BR", "gzip, br", "br;q=0.5"]) {
        const response = await get(script, { "Accept-Encoding": accepted });
        const { headers } = response;
        expect([accepted, headers.get("content-encoding"), headers.get("vary")]).toEqual([
            accepted,
            "br",
            "Accept-Encoding",
        ]);
        expect(headers.get("content-type")).toBe("text/javascript; charset=utf-8");
        const compressed = Buffer.from(await response.arrayBuffer());
        expect(headers.get("content-length")).toBe(String(compressed.length));
        expect(brotliDecompressSync(compressed).equals(content)).toBe(true);
    }
    for (const accepted of ["gzip", "*", "xbr", "identity", "br;q=0", "br; q=0.0, gzip"]) {
        const response = await get(script, { "Accept-Encoding": accepted });
        expect([accepted, response.headers.get("content-encoding")]).toEqual([accepted, null]);
        expect(response.headers.get("vary")).toBeNull();
        expect(Buffer.from(await response.arrayBuffer()).equals(content)).toBe(true);
    }
    // A page is never compressed, although its file also exists in Brotli.
    const document = await get("/dashboard", { "Accept-Encoding": "br" });
    expect([document.headers.get("content-encoding"), await document.text()]).toEqual([null, page]);
});

test("a part of a file can be requested, also of its Brotli version", async () => {
    const content = fileOf(script);
    const part = await get(script, { Range: "bytes=2-11" });
    expect([part.status, part.headers.get("content-range")]).toEqual([206, `bytes 2-11/${content.length}`]);
    expect(Buffer.from(await part.arrayBuffer()).equals(content.subarray(2, 12))).toBe(true);

    const head = await get(script, { Range: "bytes=2-11" }, "HEAD");
    expect([head.status, head.headers.get("content-length")]).toEqual([200, String(content.length)]);

    const compressed = await get(script, { Range: "bytes=0-9", "Accept-Encoding": "br" });
    expect([compressed.status, compressed.headers.get("content-encoding")]).toEqual([206, "br"]);
    expect(Buffer.from(await compressed.arrayBuffer()).equals(fileOf(`${script}.br`).subarray(0, 10))).toBe(true);

    const outside = await get(script, { Range: `bytes=${content.length}-` });
    expect([outside.status, outside.headers.get("content-range")]).toEqual([416, `bytes */${content.length}`]);
    expect(await outside.text()).toBe("");
});

test("no answer says how long it may be kept", async () => {
    const later = new Date(Date.now() + 60_000).toUTCString();
    for (const pathname of ["/", "/dashboard", "/icon.svg", script, "/nope", "/api/push/unknown"]) {
        const { headers, status } = await get(pathname, { "If-Modified-Since": later, "If-None-Match": "*" });
        expect([pathname, status]).not.toEqual([pathname, 304]);
        for (const name of ["cache-control", "etag", "expires", "last-modified"]) {
            expect([pathname, name, headers.get(name)]).toEqual([pathname, name, null]);
        }
    }
});
