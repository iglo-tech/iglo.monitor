/**
 * The monitor types that run a program. Shell scripts on the PATH of the server stand in for all of them, so that no
 * test runs the real one. Each script picks its behaviour by the target that it is asked about.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ContractServer, credentials, number, record } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";
import { checkBeat, checkOnce, checkStored, within, DOWN, UP } from "./monitor-checks";

setDefaultTimeout(60_000);

/** Writes the arguments to a log next to the script, and the process ID of a call that never ends. */
const script = (target: string, cases: string) => `
printf '%s\\n' "$*" >> "$0.calls"
case "${target}" in
*hang*) echo $$ > "$0.pid"; exec sleep 30 ;;
${cases}
esac`;

const programs = {
    tailscale: script(
        "$4",
        `up) echo 'pong from peer (100.64.0.1) via DERP(fra) in 12ms' ;;
        bare) echo 'pong from peer (100.64.0.1)' ;;
        late) echo 'ping "late" timed out' ;;
        unknown) echo 'no matching peer' ;;
        self) echo '100.64.0.2 is local Tailscale IP' ;;
        odd) echo 'something new' ;;
        broken) echo 'tailscaled is not running' >&2; exit 1 ;;
        mute) ;;`
    ),
    sipsak: script(
        "$2",
        `sip:up:*) printf 'message received:\\nSIP/2.0 200 OK\\n' ;;
        sip:absent:*) printf 'message received:\\nSIP/2.0 404 Not Found\\n' ;;
        sip:refused:*) echo 'connection refused' >&2; exit 3 ;;
        sip:mute:*) ;;
        sip:odd:*) printf 'message received:\\n' ;;
        sip:denied:*) printf 'error: request:\\nOPTIONS sip:denied SIP/2.0\\n\\nSIP/2.0 401 Unauthorized\\n' >&2; exit 1 ;;
        sip:quoted:*) printf 'SIP/2.0 503 Service Unavailable\\nX-Note: expected 200 OK\\n' ;;
        sip:early:*) printf 'SIP/2.0 100 Trying\\n\\nSIP/2.0 200 OK\\n' ;;`
    ),
    systemctl: script(
        "$2",
        `up) echo active ;;
        stopped) echo inactive; exit 3 ;;
        mute) exit 3 ;;
        chatty) printf '%0300d\\n' 0; exit 1 ;;`
    ),
    ping: `
for target; do :; done
${script(
    "$target",
    `up) echo 'rtt min/avg/max/mdev = 1.000/12.300/20.000/0.100 ms' ;;
    lost) echo '1 packets transmitted, 0 received, 100% packet loss'; exit 1 ;;
    unknown) echo 'ping: unknown: Name or service not known' >&2; exit 2 ;;
    odd) echo 'nothing to read here' ;;`
)}`,
};

let server: ContractServer;
let client: Client;

const file = (name: string) => path.join(server.dataDir, "bin", name);
// What a program is called with is behaviour, so the tests expect the exact command lines.
const calls = (program: string) =>
    fs
        .readFileSync(file(`${program}.calls`), "utf8")
        .trim()
        .split("\n");

beforeAll(async () => {
    server = await ContractServer.prepare({ programs });
    // Before the server starts: a real program must not be reachable under one of these names.
    for (const name of Object.keys(programs)) {
        const found = Bun.which(name, { PATH: `${path.join(server.dataDir, "bin")}:${process.env.PATH}` });
        if (found !== file(name)) {
            throw new Error(`The stand-in for ${name} would not be run, but ${found}`);
        }
    }
    await server.boot();
    client = await server.connect();
    expect(record(await client.request("setup", credentials.username, credentials.password)).ok).toBe(true);
    await client.login();
});

afterAll(() => server?.dispose());

/** A check of a call that never ends, and proof that its process is gone afterwards. */
async function checkHanging(program: string, values: Fields) {
    const result = await checkOnce(client, { timeout: 1, ...values });
    const pid = Number(fs.readFileSync(file(`${program}.pid`), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
    return result;
}

const checkTailscale = (hostname: string) => checkOnce(client, { type: "tailscale-ping", hostname });
const checkSip = (hostname: string) => checkOnce(client, { type: "sip-options", hostname, port: 5060 });
const checkService = (name: string) => checkOnce(client, { type: "system-service", system_service_name: name });

test("tailscale-ping", async () => {
    const up = await checkBeat(client, { type: "tailscale-ping", hostname: "up" });
    expect(up).toEqual({ status: UP, msg: "OK", ping: 12 });
    expect(calls("tailscale")).toEqual(["ping --c 1 up"]);
    // A pong that does not say how long it took has no response time.
    expect(await checkBeat(client, { type: "tailscale-ping", hostname: "bare" })).toEqual({
        status: UP,
        msg: "OK",
        ping: null,
    });
    for (const hostname of ["late", "unknown", "self", "odd", "broken", "mute"]) {
        const result = await checkTailscale(hostname);
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot(hostname);
    }
    const hanging = await within(8, () => checkHanging("tailscale", { type: "tailscale-ping", hostname: "hang" }));
    expect(hanging.status).toBe(DOWN);
    expect(hanging.msg).toMatchSnapshot("hang");
});

test("sip-options", async () => {
    expect(await checkSip("up")).toEqual({ status: UP, msg: "SIP/2.0 200 OK" });
    expect(calls("sipsak")).toEqual(["-s sip:up:5060 --from sip:sipsak@up -v"]);
    // The answer that counts is the last one.
    expect(await checkSip("early")).toEqual({ status: UP, msg: "SIP/2.0 200 OK" });
    for (const hostname of ["absent", "refused", "mute", "odd", "quoted", "denied"]) {
        const result = await checkSip(hostname);
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot(hostname);
    }
    const hanging = await checkHanging("sipsak", { type: "sip-options", hostname: "hang", port: 5060 });
    expect(hanging.status).toBe(DOWN);
    expect(hanging.msg).toMatchSnapshot("hang");
});

test("system-service", async () => {
    expect(await checkService("up")).toEqual({ status: UP, msg: "Service 'up' is running." });
    expect(calls("systemctl")).toEqual(["is-active up"]);
    for (const name of ["stopped", "mute", "chatty", "two words"]) {
        const result = await checkService(name);
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot(name);
    }
    const hanging = await checkHanging("systemctl", { type: "system-service", system_service_name: "hang" });
    expect(hanging.status).toBe(DOWN);
    expect(hanging.msg).toMatchSnapshot("hang");
});

test("system-service with a name that starts with a dash", async () => {
    const refused = { ok: false, msg: "Service name must not start with a dash" };
    const service = { type: "system-service", system_service_name: "up", active: false };
    expect(await client.request("add", monitorPayload({ ...service, system_service_name: "-dash" }))).toEqual(refused);

    const { monitorID: id } = record(await client.request("add", monitorPayload(service)));
    const edit = monitorPayload({ ...service, id, system_service_name: "-dash" });
    expect(await client.request("editMonitor", edit)).toEqual(refused);
    expect(server.row("SELECT system_service_name FROM monitor WHERE id = ?", number(id))).toEqual({
        system_service_name: "up",
    });

    const stored = await checkStored(server, client, service, { system_service_name: "-dash" });
    expect(stored).toMatchObject({ status: DOWN, msg: "Invalid service name. It must not start with a dash." });
    expect(calls("systemctl")).not.toContain("is-active -dash");

    // Only the type that uses the name refuses it.
    const other = monitorPayload({ type: "manual", system_service_name: "-dash", active: false });
    expect(await client.request("add", other)).toMatchObject({ ok: true });
});

test("ping", async () => {
    const values = { type: "ping", ping_count: 1, ping_numeric: true, packetSize: 56, ping_per_request_timeout: 1 };
    const check = (hostname: string) => checkOnce(client, { ...values, hostname });
    expect(await checkBeat(client, { ...values, hostname: "up" })).toEqual({ status: UP, msg: "", ping: 12 });
    for (const hostname of ["lost", "unknown", "odd"]) {
        const result = await check(hostname);
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot(hostname);
    }
    const hanging = await checkHanging("ping", { ...values, hostname: "hang" });
    expect(hanging.status).toBe(DOWN);
    expect(hanging.msg).toMatchSnapshot("hang");
});
