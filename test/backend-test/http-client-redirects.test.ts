/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:https";
import type { TLSSocket } from "node:tls";
import { request } from "@/server/http-client";
import { checkHttpMonitor } from "@/server/monitor-http";
import { DockerHost } from "@/server/docker";
import Webhook from "@/server/notification-providers/webhook";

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

for (const maxRedirects of [2, undefined]) {
    test(`same-port host change strips mixed-case and duplicate headers (limit ${maxRedirects})`, async () => {
        const first = serve((req) => {
            if (new URL(req.url).pathname === "/") {
                expect(req.headers.get("x-custom")).toBe("first, second");
                const target = new URL("/final", req.url);
                target.hostname = "localhost";
                return redirect(target);
            }
            return Response.json([req.headers.get("authorization"), req.headers.get("x-custom")]);
        });

        const response = await request({
            url: first.href,
            maxRedirects,
            headers: { aUtHoRiZaTiOn: "fixture", "X-Custom": "first", "x-custom": "second" },
        });
        expect(response.data).toEqual([null, null]);
        expect(new URL(response.url).port).toBe(first.port);
        expect(new URL(response.url).hostname).toBe("localhost");
    });

    for (const location of ["file:///fixture", "data:text/plain,fixture"]) {
        test(`refuses ${new URL(location).protocol} redirect (limit ${maxRedirects})`, async () => {
            const first = serve(() => redirect(location));
            await expect(request({ url: first.href, maxRedirects })).rejects.toMatchObject({
                code: "ERR_INVALID_REDIRECT",
            });
        });
    }

    test(`allows an empty 307 body across origins (limit ${maxRedirects})`, async () => {
        const destination = serve(async (req) => Response.json(await observe(req)));
        const first = serve(() => redirect(destination, 307));
        const response = await request({ url: first.href, maxRedirects, method: "POST", data: "", headers });
        expect(response.data).toEqual({ method: "POST", received: [], body: "" });
    });
}

test("proxy authentication stays on the proxy while origin credentials are dropped", async () => {
    const destination = serve(async (req) => Response.json(await observe(req)));
    const first = serve(() => redirect(destination));
    const seen: Array<string | null> = [];
    const proxy = serve((req) => {
        seen.push(req.headers.get("proxy-authorization"));
        const forwarded = new Headers(req.headers);
        forwarded.delete("proxy-authorization");
        return fetch(req.url, { headers: forwarded, redirect: "manual", proxy: "" });
    });

    const response = await request({
        url: first.href,
        headers: { Authorization: "fixture" },
        proxy: { url: proxy.href, headers: { "Proxy-Authorization": "Basic fixture" } },
    });
    expect(response.data).toEqual({ method: "GET", received: [], body: "" });
    expect(seen).toEqual(["Basic fixture", "Basic fixture"]);
});

test("a later request cannot reuse a TLS connection carrying a client identity", async () => {
    const seen: Array<boolean> = [];
    const url = await serveWithClientCertificate((_path, hasCertificate) => {
        seen.push(hasCertificate);
        return new Response("ok");
    });
    await request({ url: url.href, tls: { ...credentials(), rejectUnauthorized: false } });
    await request({ url: url.href, rejectUnauthorized: false });
    expect(seen).toEqual([true, false]);
});

type MonitorFixture = Parameters<typeof checkHttpMonitor>[0];

function monitorFixture(url: URL, options: Partial<MonitorFixture>): MonitorFixture {
    return {
        id: 1,
        user_id: 1,
        type: "http",
        name: "redirect fixture",
        url: url.href,
        timeout: 5,
        maxredirects: 2,
        keyword: "",
        jsonPath: "",
        jsonPathOperator: "",
        expectedValue: "",
        oauth_token_url: "",
        oauth_client_id: "",
        oauth_client_secret: "",
        getAcceptedStatuscodes: () => ["200-299"],
        getIgnoreTls: () => false,
        isInvertKeyword: () => false,
        isEnabledExpiryNotification: () => false,
        getSaveResponse: () => false,
        getSaveErrorResponse: () => false,
        saveResponseData: () => Promise.resolve(),
        handleTlsInfo: () => Promise.resolve(),
        ...options,
    };
}

test("monitor drops a configured Accept header on an origin change", async () => {
    const seen: Array<string | null> = [];
    const destination = serve((req) => {
        seen.push(req.headers.get("accept"));
        return new Response("ok");
    });
    const first = serve((req) => {
        seen.push(req.headers.get("accept"));
        return redirect(destination);
    });
    const monitor = monitorFixture(first, { headers: '{"Accept":"application/vnd.fixture+json"}' });
    await checkHttpMonitor(monitor, {}, {}, { settings: {}, notificationProviderRegistry: {} });
    expect(seen).toEqual(["application/vnd.fixture+json", "*/*"]);
});

test("OAuth refresh retries the original monitor URL without forwarding either token", async () => {
    const initial: Array<string | null> = [];
    const redirected: Array<string | null> = [];
    const token = serve(() => Response.json({ access_token: "fixture-new", token_type: "Bearer", expires_in: 60 }));
    const destination = serve((req) => {
        redirected.push(req.headers.get("authorization"));
        return new Response("authorization required", { status: 401 });
    });
    const first = serve((req) => {
        const authorization = req.headers.get("authorization");
        initial.push(authorization);
        return authorization === "Bearer fixture-new" ? new Response("ok") : redirect(destination);
    });

    const monitor = monitorFixture(first, {
        auth_method: "oauth2-cc",
        oauth_token_url: token.href,
        oauth_client_id: "fixture-id",
        oauth_client_secret: "fixture-secret",
        oauthAccessToken: {
            token_type: "Bearer",
            access_token: "fixture-old",
            expires_at: Math.floor(Date.now() / 1000) + 60,
        },
    });

    await checkHttpMonitor(monitor, {}, {}, { settings: {}, notificationProviderRegistry: {} });
    expect(initial).toEqual(["Bearer fixture-old", "Bearer fixture-new"]);
    expect(redirected).toEqual([null]);
});

test("webhook rejects a cross-origin 307 before sending its payload to the destination", async () => {
    let calls = 0;
    const destination = serve(() => {
        calls++;
        return new Response("unexpected");
    });
    const first = serve(() => redirect(destination, 307));
    await expect(new Webhook({}).send({ webhookURL: first.href }, "fixture")).rejects.toThrow(
        "Cross-origin redirect would resend the request body"
    );
    expect(calls).toBe(0);
});

for (const status of [301, 302, 303]) {
    test(`webhook does not treat the GET after a ${status} as successful delivery`, async () => {
        const received: Array<string> = [];
        const url = serve(async (req) => {
            received.push(req.method);
            await req.text();
            return new URL(req.url).pathname === "/" ? redirect("/final", status) : new Response("ok");
        });

        await expect(new Webhook({}).send({ webhookURL: url.href }, "fixture")).rejects.toThrow("Use the final URL");
        expect(received).toEqual(["POST"]);
    });
}

for (const status of [307, 308]) {
    test(`webhook delivers the POST payload after a same-origin ${status}`, async () => {
        const url = serve(async (req) => {
            const payload = await req.json();
            if (new URL(req.url).pathname === "/") {
                return redirect("/final", status);
            }
            expect(req.method).toBe("POST");
            expect(payload).toEqual({ msg: "fixture", heartbeat: null, monitor: null });
            return new Response("ok");
        });

        expect(await new Webhook({}).send({ webhookURL: url.href }, "fixture")).toBe("Sent Successfully.");
    });
}

test.each(["file:///fixture", "DaTa:text/plain,fixture", "S3://fixture/object"])(
    "refuses %s as the initial URL",
    async (url) => {
        await expect(request({ url })).rejects.toMatchObject({
            code: "ERR_INVALID_HTTP_URL",
            message: "Request URL must use HTTP or HTTPS",
        });
    }
);

for (const maxRedirects of [2, undefined]) {
    test.each(["FiLe:///fixture", "DaTa:text/plain,fixture", "s3://fixture/object", "S3://fixture/object"])(
        `refuses %s as a redirect target (limit ${maxRedirects})`,
        async (location) => {
            const url = serve(() => redirect(location));
            await expect(request({ url: url.href, maxRedirects })).rejects.toMatchObject({
                code: "ERR_INVALID_REDIRECT",
                message: "Redirect URL must use HTTP or HTTPS",
            });
        }
    );
}

test("accepts mixed-case HTTP in initial and redirect URLs", async () => {
    const url = serve((req) => {
        if (new URL(req.url).pathname === "/") {
            const target = new URL("/final", req.url);
            return redirect(target.href.replace(/^http:/, "hTtP:"));
        }
        return new Response("ok");
    });
    const response = await request({ url: url.href.replace(/^http:/, "HtTp:") });
    expect(response.data).toBe("ok");
});

test("Docker Unix socket requests use an HTTP URL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "iglo-docker-http-"));
    const socketPath = join(dir, "docker.sock");
    const server = Bun.serve({
        unix: socketPath,
        fetch: () => Response.json([{ ImageID: "fixture" }]),
    });
    try {
        expect(await DockerHost.testDockerHost({ dockerType: "socket", dockerDaemon: socketPath })).toBe(1);
    } finally {
        await server.stop(true);
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Docker TCP daemon addresses are converted to HTTP before resolving a relative URL", async () => {
    const url = serve((req) => new Response(new URL(req.url).pathname));
    const baseURL = DockerHost.patchDockerURL(url.href.replace(/^http:/, "tcp:"));
    expect((await request({ baseURL, url: "/containers/json" })).data).toBe("/containers/json");
});
