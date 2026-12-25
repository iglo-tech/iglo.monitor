import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer } from "./harness";
import type { Fields } from "./harness";
import { monitorPayload } from "./payloads";
import { sendRaw } from "./raw-request";

setDefaultTimeout(60_000);

const UP = 1;
const DOWN = 0;
/** What a push without any values stores. */
const plain = { status: UP, msg: "OK", ping: null };
const json = "application/json; charset=utf-8";
/** The pushes of a monitor are handled in order, so the last row is that of the last push. */
const lastBeats = "SELECT status, msg, ping FROM heartbeat WHERE id > ? ORDER BY id";

let server: ContractServer;

const newestBeat = () => Number(server.query("SELECT coalesce(max(id), 0) AS id FROM heartbeat")[0]?.id);

/** The answer to a request, and the heartbeats that it stored. */
async function pushed(request: () => Promise<Response>) {
    const newest = newestBeat();
    const response = await request();
    const body = await response.text();
    return { status: response.status, body, beats: server.query(lastBeats, newest) };
}

const accepted = (beat: Fields = plain) => ({ status: 200, body: '{"ok":true}', beats: [beat] });
const refused = (msg: string) => ({ status: 404, body: JSON.stringify({ ok: false, msg }), beats: [] });
const unknown = refused("Monitor not found or not active.");

const push = (pathname: string, init?: RequestInit) => pushed(() => fetch(`${server.url}/api/push${pathname}`, init));

beforeAll(async () => {
    const started = await ContractServer.startWithAdmin();
    server = started.server;
    for (const pushToken of ["token", "a b/ü"]) {
        const payload = monitorPayload({ type: "push", pushToken, maxretries: 0 });
        expect(await started.client.request("add", payload)).toMatchObject({ ok: true });
    }
});

afterAll(() => server?.dispose());

test("every method counts as a push", async () => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        expect([method, await push(`/token?msg=${method}`, { method })]).toEqual([
            method,
            accepted({ ...plain, msg: method }),
        ]);
    }
    expect(await push("/token?msg=HEAD", { method: "HEAD" })).toEqual({
        ...accepted({ ...plain, msg: "HEAD" }),
        body: "",
    });
});

test("only the status up means up, and an empty value counts as missing", async () => {
    const cases: Array<[string, Fields]> = [
        ["", plain],
        ["?status=", plain],
        ["?status=up", plain],
        ["?status=UP", { ...plain, status: DOWN }],
        ["?status=1", { ...plain, status: DOWN }],
        ["?status=up&status=down", plain],
        ["?status=down&status=up", { ...plain, status: DOWN }],
        ["?Status=down", plain],
    ];
    for (const [query, beat] of cases) {
        expect([query, await push(`/token${query}`)]).toEqual([query, accepted(beat)]);
    }
});

test("the message is stored as it is", async () => {
    const long = "x".repeat(8000);
    const cases: Array<[string, string]> = [
        ["", "OK"],
        ["a+b%20c", "a b c"],
        ["%C5%BC%F0%9F%98%80", "ż😀"],
        ["%zz", "%zz"],
        ["a%0Ab", "a\nb"],
        ["%3Cb%3E", "<b>"],
        [long, long],
    ];
    for (const [value, msg] of cases) {
        expect([value, await push(`/token?msg=${value}`)]).toEqual([value, accepted({ ...plain, msg })]);
    }
});

test("the ping is the number at the start of the text", async () => {
    const cases: Array<[string, number | null]> = [
        ["", null],
        ["0", 0],
        ["1.5", 1.5],
        ["1e3", 1000],
        ["5abc", 5],
        ["%2025", 25],
        ["100000000000", 100_000_000_000],
    ];
    for (const [value, ping] of cases) {
        expect([value, await push(`/token?ping=${value}`)]).toEqual([value, accepted({ ...plain, ping })]);
    }
    const invalid = refused("Invalid ping value. Must be between 0 and 100000000000 ms.");
    for (const value of ["abc", "-1", "Infinity", "NaN", "100000000001"]) {
        expect([value, await push(`/token?ping=${value}`)]).toEqual([value, invalid]);
    }
});

test("the token is decoded and exact", async () => {
    expect(await push("/a%20b%2F%C3%BC")).toEqual(accepted());
    for (const token of ["TOKEN", "%zz", "%00", "token%3Fstatus=down", "t".repeat(9000)]) {
        expect([token, await push(`/${token}`)]).toEqual([token, unknown]);
    }
    const { headers } = await fetch(`${server.url}/api/push/unknown`);
    expect([headers.get("content-type"), headers.get("x-frame-options")]).toEqual([json, "SAMEORIGIN"]);
});

test("another path is not a push", async () => {
    const missing = { status: 404, body: "Not found.", beats: [] };
    for (const pathname of ["", "/", "/token/", "//token", "/token/more"]) {
        expect([pathname, await push(pathname)]).toEqual([pathname, missing]);
    }
    expect(await pushed(() => fetch(`${server.url}/API/push/token`))).toEqual(missing);
});

test("the body is ignored, also if it is broken or never ends", async () => {
    const bodies: Array<[string, string]> = [
        ["application/x-www-form-urlencoded", "status=down&msg=form"],
        ["application/json", '{"status":"down"}'],
        ["application/json", "{"],
    ];
    for (const [type, body] of bodies) {
        const init = { method: "POST", body, headers: { "Content-Type": type } };
        expect([body, await push("/token", init)]).toEqual([body, accepted()]);
    }
    const start = ["POST /api/push/token HTTP/1.1", "Host: monitor.test", "Connection: close"];
    const newest = newestBeat();
    const unfinished = await sendRaw(server, [...start, "Content-Length: 100"], "abc");
    expect([unfinished.status, unfinished.body]).toEqual([200, '{"ok":true}']);
    expect(server.query(lastBeats, newest)).toEqual([plain]);
});

test("a body above the limit is refused before the push counts", async () => {
    const newest = newestBeat();
    const start = ["POST /api/push/token HTTP/1.1", "Host: monitor.test", "Connection: close"];
    expect((await sendRaw(server, [...start, "Content-Length: 200000000"])).status).toBe(413);
    expect(server.query(lastBeats, newest)).toEqual([]);
});
