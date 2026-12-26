import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { textResponse } from "@/server/bun-response";
import { answerWith } from "@/../test/request-handler";

const request = (pathname: string, init?: RequestInit) => new Request(`http://localhost${pathname}`, init);

/** What Bun gives for a request without a usable host name: the URL is only the path. */
const withoutURL = (pathname: string, headers: Record<string, string> = {}) =>
    Object.defineProperty(new Request("http://localhost", { headers }), "url", { value: pathname });

const describeAnswer = async (response: Response | undefined) => [
    response?.status,
    await response?.text(),
    response?.headers.get("x-frame-options"),
];

test("a request goes to the push route, the frontend, or nowhere", async () => {
    const tokens: Array<string> = [];
    const answer = answerWith({ receive: (token) => Effect.sync(() => void tokens.push(token)) });

    expect(await describeAnswer(await answer(request("/api/push/one", { method: "POST" })))).toEqual([
        200,
        '{"ok":true}',
        "SAMEORIGIN",
    ]);
    expect(tokens).toEqual(["one"]);
    expect((await answer(request("/dashboard")))?.headers.get("content-type")).toBe("text/html; charset=utf-8");
    for (const [method, status] of [
        ["GET", 302],
        ["HEAD", 302],
        ["POST", 404],
    ] as const) {
        expect([method, (await answer(request("/", { method })))?.status]).toEqual([method, status]);
    }
    expect(await describeAnswer(await answer(request("/nope")))).toEqual([404, "Not found.", "SAMEORIGIN"]);
});

test("a request without a host name is answered, and one with an unusable name is refused", async () => {
    const answer = answerWith({});

    expect((await answer(withoutURL("/dashboard")))?.status).toBe(200);
    expect(await describeAnswer(await answer(withoutURL("/dashboard", { Host: "a b" })))).toEqual([
        400,
        "The request has no usable host name.",
        "SAMEORIGIN",
    ]);
});

test("a WebSocket opens only if the realtime service and Bun accept it, and with a host name", async () => {
    const init = { headers: { Upgrade: "WebSocket" } };
    const data = { headers: {}, remoteAddress: "192.0.2.1" };
    const peers: Array<string> = [];
    const accepting = {
        accept: (_request: Request, peer: string) => {
            peers.push(peer);
            return Option.some(data);
        },
        upgrade: () => true,
    };
    const refused = [403, "WebSocket upgrade rejected.", "SAMEORIGIN"];

    expect(await answerWith(accepting)(request("/ws", init))).toBeUndefined();
    expect(await describeAnswer(await answerWith(accepting)(withoutURL("/ws", init.headers)))).toEqual(refused);
    expect(peers).toEqual(["192.0.2.1", "192.0.2.1"]);
    for (const parts of [
        { ...accepting, accept: () => Option.none() },
        { ...accepting, upgrade: () => false },
    ]) {
        expect(await describeAnswer(await answerWith(parts)(request("/ws", init)))).toEqual(refused);
    }
});

test("the snapshot routes come first, and their failure reaches the listener", async () => {
    const answer = answerWith({
        answerSnapshot: ({ url }) => {
            const { pathname } = new URL(url);
            if (pathname === "/_e2e/failing") {
                return Promise.reject(new Error("no snapshot"));
            }
            return pathname === "/dashboard" ? textResponse("snapshot", { disableFrameSameOrigin: true }) : null;
        },
    });

    expect(await (await answer(request("/dashboard")))?.text()).toBe("snapshot");
    expect((await answer(request("/setup")))?.status).toBe(200);
    expect(await answer(request("/_e2e/failing")).then(String, String)).toBe("Error: no snapshot");
});
