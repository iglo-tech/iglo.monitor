import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer } from "./harness";
import { monitorPayload } from "./payloads";
import { sendRaw } from "./raw-request";

setDefaultTimeout(60_000);

let server: ContractServer;

const ask = (...lines: Array<string>) => sendRaw(server, lines);

beforeAll(async () => {
    const started = await ContractServer.startWithAdmin();
    server = started.server;
    const push = monitorPayload({ type: "push", pushToken: "no-host" });
    expect(await started.client.request("add", push)).toMatchObject({ ok: true });
});

afterAll(() => server?.dispose());

test("a request of HTTP/1.0 without a host name gets the normal answer", async () => {
    const root = await ask("GET / HTTP/1.0");
    expect([root.status, root.headers.get("location")]).toEqual([302, "/dashboard"]);
    const page = await ask("GET /dashboard?from=check HTTP/1.0");
    expect([page.status, page.headers.get("x-frame-options")]).toEqual([200, "SAMEORIGIN"]);
    expect((await ask("GET //dashboard HTTP/1.0")).status).toBe(404);
    const part = await ask("GET /icon.svg HTTP/1.0", "Range: bytes=0-3");
    expect([part.status, part.body]).toEqual([206, "<svg"]);
    expect((await ask("DELETE /dashboard HTTP/1.0")).status).toBe(404);
    const push = await ask("GET /api/push/no-host?msg=old+client HTTP/1.0");
    expect([push.status, push.body]).toEqual([200, '{"ok":true}']);
    const posted = await sendRaw(
        server,
        ["POST /api/push/no-host?msg=posted HTTP/1.0", "Content-Type: text/plain", "Content-Length: 4"],
        "body"
    );
    expect([posted.status, posted.body]).toEqual([200, '{"ok":true}']);
    expect(server.query("SELECT msg FROM heartbeat ORDER BY id")).toEqual([{ msg: "old client" }, { msg: "posted" }]);
});

test("a WebSocket needs a host name, and the log has the address of the client", async () => {
    const upgrade = [
        "GET /ws HTTP/1.0",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
    ];
    for (const lines of [upgrade, [...upgrade, "Origin: http://other.test"]]) {
        const { status, body } = await ask(...lines);
        expect([status, body]).toEqual([403, "WebSocket upgrade rejected."]);
    }
    expect(server.output()).toContain("Origin (http://other.test) does not match host (null), IP: 127.0.0.1");
});

test("a request without a usable host name gets a clear answer, and no error in the log", async () => {
    for (const host of ["", "a b", "monitor.test:99999"]) {
        const { status, headers, body } = await ask("GET /dashboard HTTP/1.1", `Host: ${host}`, "Connection: close");
        expect([host, status, body]).toEqual([host, 400, "The request has no usable host name."]);
        expect(headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(headers.get("x-frame-options")).toBe("SAMEORIGIN");
    }
    expect(server.output()).not.toContain("request failed");
});

test("a push that fails because of the server gets a fixed answer, and the log has the kind of error", async () => {
    const beats = server.query("SELECT id FROM heartbeat");
    server.execute(
        "CREATE TRIGGER refused BEFORE INSERT ON heartbeat BEGIN SELECT RAISE(ABORT, 'no-host sent private text'); END"
    );
    const response = await fetch(`${server.url}/api/push/no-host?msg=private+text`);
    server.execute("DROP TRIGGER refused");
    expect([response.status, await response.json()]).toEqual([
        404,
        { ok: false, msg: "The server could not process the request. See the server log for details." },
    ]);
    expect(server.query("SELECT id FROM heartbeat")).toEqual(beats);
    expect(server.output()).toContain("A push failed: SQLITE_CONSTRAINT_TRIGGER");
    expect(server.output()).not.toContain("private text");
    expect(server.output()).not.toContain("no-host");
});
