/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { TLSSocket } from "node:tls";
import { request } from "@/server/http-client";

const headers = {
    Authorization: "Bearer fixture-token",
    Cookie: "session=fixture-cookie",
    "Proxy-Authorization": "Basic fixture-proxy",
    "x-provider-api-key": "fixture-key",
    "Content-Type": "text/plain",
};
const body = "fixture payload";
const hostname = "127.0.0.1";
const certDir = new URL("../manual-test-radius-tls/certs/", import.meta.url);

const cleanups: Array<() => void> = [];

afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
        cleanup();
    }
});

function serve(fetch: (request: Request) => Response | Promise<Response>, tls?: Bun.TLSOptions) {
    const server = Bun.serve({ hostname, port: 0, fetch, tls });
    cleanups.push(() => void server.stop(true));
    return server.url;
}

function redirect(location: URL | string, status = 302) {
    return new Response(null, { status, headers: { Location: String(location) } });
}

async function observe(request: Request) {
    const received = Object.keys(headers).filter((name) => request.headers.has(name));
    return { method: request.method, received, body: await request.text() };
}

function credentials() {
    return {
        cert: readFileSync(new URL("redis.crt", certDir)),
        key: readFileSync(new URL("redis.key", certDir)),
    };
}

async function serveWithClientCertificate(respond: (path: string, hasCertificate: boolean) => Response) {
    const identity = credentials();
    const server = createServer(
        { ...identity, ca: identity.cert, requestCert: true, rejectUnauthorized: false },
        (req, res) => {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- An HTTPS server only has TLS sockets.
            const peer = (req.socket as TLSSocket).getPeerCertificate();
            const response = respond(req.url ?? "/", Boolean(peer?.fingerprint));
            res.writeHead(response.status, Object.fromEntries(response.headers));
            void response.text().then((text) => res.end(text));
        }
    );
    cleanups.push(() => {
        server.close();
        server.closeAllConnections();
    });
    return new Promise<URL>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, hostname, () => {
            const address = server.address();
            if (address && typeof address !== "string") {
                resolve(new URL(`https://${hostname}:${address.port}/`));
            } else {
                reject(new Error("Expected a TCP address"));
            }
        });
    });
}

for (const maxRedirects of [5, undefined, 0.5]) {
    describe(`redirect policy with maxRedirects=${maxRedirects}`, () => {
        for (const status of [301, 302, 303, 307, 308]) {
            test(`same-origin ${status} retains credentials and preserves method semantics`, async () => {
                const url = serve(async (req) => {
                    if (new URL(req.url).pathname === "/") {
                        return redirect("/final", status);
                    }
                    return Response.json(await observe(req));
                });

                const response = await request({ url: url.href, maxRedirects, method: "POST", headers, data: body });
                const preserveBody = status === 307 || status === 308;
                expect(response.data).toEqual({
                    method: preserveBody ? "POST" : "GET",
                    received: Object.keys(headers).filter((name) => preserveBody || name !== "Content-Type"),
                    body: preserveBody ? body : "",
                });
            });

            test(`port-only ${status} carries no origin headers or body`, async () => {
                const destination = serve(async (req) => Response.json(await observe(req)));
                const url = serve(() => redirect(destination, status));
                const preserveMethod = status === 307 || status === 308;
                const response = await request({
                    url: url.href,
                    maxRedirects,
                    method: "POST",
                    headers,
                    data: preserveMethod ? undefined : body,
                });

                expect(response.data).toEqual({ method: preserveMethod ? "POST" : "GET", received: [], body: "" });
            });
        }

        for (const status of [307, 308]) {
            test(`cross-origin ${status} with a body fails before connecting`, async () => {
                let hits = 0;
                const destination = serve(() => {
                    hits++;
                    return new Response("unexpected");
                });
                destination.username = "fixture-user";
                destination.password = "fixture-password";
                destination.search = "?token=fixture-query";
                const url = serve(() => redirect(destination, status));

                await expect(
                    request({ url: url.href, maxRedirects, method: "POST", headers, data: body })
                ).rejects.toMatchObject({
                    code: "ERR_CROSS_ORIGIN_REDIRECT_BODY",
                    message: "Cross-origin redirect would resend the request body",
                    response: null,
                });
                expect(hits).toBe(0);
            });
        }

        test("scheme-only downgrade cannot resend a body", async () => {
            const url = serve((req) => {
                const destination = new URL(req.url);
                destination.protocol = "http:";
                return redirect(destination, 307);
            }, credentials());

            await expect(
                request({
                    url: url.href,
                    maxRedirects,
                    method: "POST",
                    data: body,
                    rejectUnauthorized: false,
                })
            ).rejects.toMatchObject({ code: "ERR_CROSS_ORIGIN_REDIRECT_BODY" });
        });

        test("returning to the original origin does not restore headers", async () => {
            const seen: Array<Array<string>> = [];
            const first = serve(async (req) => {
                seen.push((await observe(req)).received);
                return new URL(req.url).pathname === "/" ? redirect(secondWithUserInfo) : new Response("done");
            });
            const second = serve(async (req) => {
                seen.push((await observe(req)).received);
                return new URL(req.url).pathname === "/" ? redirect("/next") : redirect(returnWithUserInfo);
            });
            const secondWithUserInfo = new URL(second);
            secondWithUserInfo.username = "fixture-user";
            secondWithUserInfo.password = "fixture-password";
            const returnWithUserInfo = new URL("/return", first);
            returnWithUserInfo.username = "fixture-user";
            returnWithUserInfo.password = "fixture-password";

            const response = await request({ url: first.href, maxRedirects, headers });
            expect(response.url).toBe(new URL("/return", first).href);
            expect(seen).toEqual([Object.keys(headers), [], [], []]);
        });

        test("scopes TLS client identity to the original origin", async () => {
            const seen: Array<boolean> = [];
            const first = await serveWithClientCertificate((path, hasCertificate) => {
                seen.push(hasCertificate);
                if (path === "/") {
                    return redirect("/same-origin");
                }
                return path === "/same-origin" ? redirect(second) : new Response("done");
            });
            const second = await serveWithClientCertificate((_path, hasCertificate) => {
                seen.push(hasCertificate);
                return redirect(new URL("/return", first));
            });

            const response = await request({
                url: first.href,
                maxRedirects,
                tls: { ...credentials(), rejectUnauthorized: false },
            });
            expect(response.data).toBe("done");
            expect(seen).toEqual([true, true, false, false]);
        });
    });
}

test("default-limit 302 preserves same-origin PUT but refuses to replay it across origins", async () => {
    const destination = serve(() => new Response("unexpected"));
    const first = serve(async (req) => {
        switch (new URL(req.url).pathname) {
            case "/":
                return redirect("/same-origin");
            case "/same-origin":
                return Response.json(await observe(req));
            default:
                return redirect(destination);
        }
    });
    const options = { method: "PUT", data: body, headers };
    expect((await request({ ...options, url: first.href })).data).toEqual({
        method: "PUT",
        received: Object.keys(headers),
        body,
    });
    await expect(request({ ...options, url: new URL("/cross-origin", first).href })).rejects.toMatchObject({
        code: "ERR_CROSS_ORIGIN_REDIRECT_BODY",
    });
});
