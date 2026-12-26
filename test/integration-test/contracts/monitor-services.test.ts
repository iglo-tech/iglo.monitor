import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import dgram from "node:dgram";
import { ContractServer, number, record } from "./harness";
import type { Client, Fields } from "./harness";
import {
    checkBeat,
    checkOnce,
    within,
    DOWN,
    PATIENT,
    expectNoSecret,
    refusedPort,
    StandIn,
    UP,
    withoutTime,
} from "./monitor-checks";

setDefaultTimeout(60_000);

const steamKey = "steam-k3y-0123456789";
const globalpingToken = "globalping-t0ken-0123456789";
const gameToken = "game-t0ken-0123456789";
const password = "s3cret-Passw0rd";

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

async function check(values: Fields) {
    const result = await checkOnce(client, { timeout: PATIENT, ...values });
    expectNoSecret(server, result, [steamKey, globalpingToken, gameToken, password]);
    return result;
}

/** Never answers. */
function silence() {
    return new Promise<Response>(() => {});
}

function steam(values: Fields = { ignoreTls: true }) {
    return check({ type: "steam", hostname: "127.0.0.1", port: 27_015, ...values });
}

test("steam: found, not found, a refused key and an API that does not answer", async () => {
    expect(await steam()).toEqual({ status: DOWN, msg: "Steam API Key not found" });
    expect(record(await client.request("setSettings", { steamAPIKey: steamKey }, "")).ok).toBe(true);

    server.outbound.respond = () => Response.json({ response: { servers: [{ name: "Contract Server" }] } });
    expect(await steam()).toEqual({ status: UP, msg: "Contract Server" });
    const sent = new URL(server.outbound.requests.at(-1)?.url ?? "");
    expect(`${sent.host}${sent.pathname}`).toBe("api.steampowered.com/IGameServersService/GetServerList/v1/");
    expect(sent.searchParams.get("key")).toBe(steamKey);
    expect(sent.searchParams.get("filter")).toBe(String.raw`addr\127.0.0.1:27015`);

    // The certificate of the stand-in is not one that the server trusts.
    const untrusted = await steam({});
    expect(untrusted.status).toBe(DOWN);
    expect(untrusted.msg).toMatchSnapshot("untrusted certificate");

    for (const [name, respond] of [
        ["not found", () => Response.json({ response: {} })],
        ["refused key", () => new Response("Forbidden", { status: 403 })],
        ["no answer", silence],
    ] as const) {
        server.outbound.respond = respond;
        const result = await steam({ ignoreTls: true, ...(name === "no answer" && { timeout: 2 }) });
        expect(result.status).toBe(DOWN);
        expect(withoutTime(result.msg)).toMatchSnapshot(name);
    }
});

const found = () => Response.json({ response: { servers: [{ name: "Contract Server" }] } });

test("steam: the host is looked up, and the accepted codes and the ping are those of the monitor", async () => {
    expect(record(await client.request("setSettings", { steamAPIKey: steamKey }, "")).ok).toBe(true);
    const values = { type: "steam", port: 27_015, ignoreTls: true, timeout: PATIENT };
    server.outbound.respond = found;
    const beat = await checkBeat(client, { ...values, hostname: "localhost" });
    expect(beat).toMatchObject({ status: UP, msg: "Contract Server", ping: expect.any(Number) });
    const [filter] = server.outbound.requests.slice(-1).map(({ url }) => new URL(url).searchParams.get("filter"));
    expect(filter).toBe(String.raw`addr\127.0.0.1:27015`);

    const asked = server.outbound.requests.length;
    const unknown = await steam({ ignoreTls: true, hostname: "nowhere.invalid" });
    expect(unknown.status).toBe(DOWN);
    expect(unknown.msg).toStartWith('Unable to resolve Steam server hostname "nowhere.invalid": ');
    expect(server.outbound.requests).toHaveLength(asked);

    server.outbound.respond = () => Response.json({ response: { servers: [{ name: "Other" }] } }, { status: 418 });
    expect((await steam()).status).toBe(DOWN);
    expect(await steam({ ignoreTls: true, accepted_statuscodes: ["400-499"] })).toEqual({ status: UP, msg: "Other" });
});

test("steam: a server that does not answer a ping is still up", async () => {
    expect(record(await client.request("setSettings", { steamAPIKey: steamKey }, "")).ok).toBe(true);
    server.outbound.respond = found;
    // An address for documentation, which nobody has.
    const beat = await checkBeat(client, {
        type: "steam",
        hostname: "192.0.2.1",
        port: 27_015,
        ignoreTls: true,
        timeout: 2,
    });
    expect(beat).toMatchObject({ status: UP, msg: "Contract Server" });
});

const probe = {
    continent: "EU",
    country: "PL",
    city: "Warsaw",
    asn: 64_500,
    network: "Contract",
    state: null,
    tags: [],
};
const measurement = {
    id: "contract",
    type: "ping",
    status: "finished",
    results: [{ probe, result: { status: "finished", timings: [{ rtt: 5 }], stats: { avg: 5 }, rawOutput: "" } }],
};

/** The API with a measurement that is finished at once. */
function globalpingApi(request: { method: string }) {
    return request.method === "POST"
        ? Response.json({ id: "contract", probesCount: 1 }, { status: 202 })
        : Response.json(measurement);
}

function ping(values: Fields = {}) {
    return check({
        type: "globalping",
        subtype: "ping",
        hostname: "monitor.test",
        location: "world",
        protocol: "ICMP",
        ...values,
    });
}

/** An error of the API. */
function apiError(status: number, type: string) {
    return () => Response.json({ error: { type, message: `${type} by the stand-in` } }, { status });
}

test("globalping: up, a refused token, a rate limit and an API that does not answer", async () => {
    expect(record(await client.request("setSettings", { globalpingApiToken: globalpingToken }, "")).ok).toBe(true);
    server.outbound.respond = globalpingApi;
    const up = await ping();
    expect(up.status).toBe(UP);
    expect(up.msg).toMatchSnapshot("up");
    expect(server.outbound.requests.at(-1)?.headers.authorization).toBe(`Bearer ${globalpingToken}`);

    for (const [name, respond] of [
        ["refused token", apiError(401, "unauthorized")],
        ["rate limit", apiError(429, "rate_limit_exceeded")],
        ["no answer", silence],
    ] as const) {
        server.outbound.respond = respond;
        const result = await ping(name === "no answer" ? { timeout: 2 } : {});
        expect(result.status).toBe(DOWN);
        expect(withoutTime(result.msg)).toMatchSnapshot(name);
    }
});

test("gamedig: a game server that does not answer", async () => {
    const silent = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => {
        silent.bind(0, "127.0.0.1", resolve);
    });
    try {
        const values = {
            type: "gamedig",
            game: "csgo",
            hostname: "127.0.0.1",
            port: silent.address().port,
            gamedigGivenPortOnly: true,
            gamedigToken: gameToken,
            timeout: 1,
        };
        const result = await within(8, () => check(values));
        expect(result.status).toBe(DOWN);
        expect(result.msg.replaceAll(String(silent.address().port), "<port>")).toMatchSnapshot();
    } finally {
        silent.close();
    }
});

test("gamedig: a game server that answers, one that fails, and a game that nobody knows", async () => {
    const asked: Array<string> = [];
    let status = 200;
    using game = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            asked.push(new URL(request.url).search);
            // The driver needs a list of players.
            const slots = '<Slots capacity="2" numUsed="0"><Player isUsed="false"/><Player isUsed="false"/></Slots>';
            const body = `<Server version="1" name=" Contract Farm " mapName="Map">${slots}</Server>`;
            return new Response(body, { status, headers: { "Content-Type": "application/xml" } });
        },
    });
    const values = {
        type: "gamedig",
        game: "farmingsimulator22",
        hostname: "127.0.0.1",
        port: game.port,
        gamedigGivenPortOnly: true,
        gamedigToken: gameToken,
        timeout: 5,
    };
    const beat = await checkBeat(client, values);
    expect(beat).toMatchObject({ status: UP, msg: "Contract Farm", ping: expect.any(Number) });
    expect(asked).toEqual([`?code=${gameToken}`]);

    status = 403;
    const results = { refused: await check(values), "an unknown game": await check({ ...values, game: "chess" }) };
    expect(results).toMatchSnapshot();
});

test("real-browser: a remote browser that refuses the connection or says nothing", async () => {
    using silent = new StandIn();
    for (const [name, port] of [
        ["refused", refusedPort()],
        ["silent", silent.port],
    ] as const) {
        const remote = { name, url: `ws://127.0.0.1:${port}/?token=${password}` };
        const remote_browser = record(await client.request("addRemoteBrowser", remote, null)).id;
        const result = await check({
            type: "real-browser",
            url: "http://127.0.0.1:1/",
            remote_browser: number(remote_browser),
            ...(name === "silent" && { timeout: 2 }),
        });
        expect(result.status).toBe(DOWN);
        // A compiled binary does not name the call that failed.
        const msg = result.msg.replace(/^connect: /, "");
        expect(withoutTime(msg).replaceAll(String(port), "<port>")).toMatchSnapshot(name);
    }
    expect(await silent.allClosed()).toBe(true);
});

test("group: a group without children is pending", async () => {
    const result = await check({ type: "group" });
    expect(result).toMatchSnapshot();
});
