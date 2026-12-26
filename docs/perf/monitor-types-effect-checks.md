# Script and output of the single checks

For [the cost of a check](monitor-types-effect.md). Make two checkouts, `before` and `after`, next to `parent.ts`, run
`bun install` in both, copy `child.ts` into the `out/` of each and run `bun parent.ts 5`.

## Output

Per type and side, the median of the 5 rounds with the lowest and highest one. CPU and duration are in milliseconds,
RSS is in MiB.

```text
first ping before {"ping":0}
first ping after {"status":1,"msg":"","ping":0}
first port before {"ping":2,"msg":"2 ms","status":1}
first port after {"status":1,"msg":"3 ms","ping":3}
first dns before {"ping":3,"msg":"Records: 127.0.0.1","status":1}
first dns after {"status":1,"msg":"Records: 127.0.0.1","ping":2}
first snmp before {"status":1,"msg":"JSON query passes (comparing 7 != )"}
first snmp after {"status":1,"msg":"JSON query passes (comparing 7 != )"}
first websocket before {"status":1,"msg":"1000 - OK"}
first websocket after {"status":1,"msg":"1000 - OK"}
ping before        cpuPerCheck 1.200 (1.100-1.200) duration 1.113 (1.100-1.122) rss 48.191 (48.160-48.469)
ping after         cpuPerCheck 1.300 (1.250-1.300) duration 1.142 (1.138-1.160) rss 53.141 (52.781-53.348)
port before        cpuPerCheck 0.090 (0.080-0.090) duration 0.063 (0.062-0.063) rss 54.816 (54.621-55.191)
port after         cpuPerCheck 0.150 (0.140-0.160) duration 0.090 (0.088-0.094) rss 62.730 (62.355-62.941)
dns before         cpuPerCheck 0.070 (0.070-0.080) duration 0.080 (0.079-0.093) rss 51.438 (51.242-51.762)
dns after          cpuPerCheck 0.140 (0.140-0.140) duration 0.124 (0.121-0.144) rss 58.453 (58.313-58.703)
snmp before        cpuPerCheck 0.190 (0.170-0.200) duration 0.159 (0.159-0.161) rss 62.754 (62.719-63.168)
snmp after         cpuPerCheck 0.300 (0.290-0.310) duration 0.196 (0.196-0.217) rss 69.773 (69.504-69.816)
websocket before   cpuPerCheck 0.080 (0.070-0.090) duration 0.133 (0.130-0.149) rss 50.438 (50.012-50.563)
websocket after    cpuPerCheck 0.170 (0.160-0.170) duration 0.182 (0.174-0.184) rss 59.762 (59.480-60.191)
```

## parent.ts

```ts
import dgram from "node:dgram";

const [rounds = "5", scale = "1"] = process.argv.slice(2);
const root = import.meta.dir;

const tcp = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const web = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("", { status: 400 })),
    websocket: { message() {} },
});
const udp = async (answer: (request: Buffer) => Buffer) => {
    const socket = dgram.createSocket("udp4");
    socket.on("message", (request, sender) => socket.send(answer(request), sender.port, sender.address));
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    return socket.address().port;
};
const dns = await udp((request) => {
    let end = 12;
    while (request[end]! !== 0) end += request[end]! + 1;
    const question = request.subarray(12, end + 5);
    const header = Buffer.from([request[0]!, request[1]!, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
    const record = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1]);
    return Buffer.concat([header, question, record]);
});
function snmpAnswer(request: Buffer): Buffer {
    const tag = request.readUInt8(0);
    const short = request.readUInt8(1) < 0x80;
    const header = short ? 2 : 2 + (request.readUInt8(1) & 0x7f);
    const length = short ? request.readUInt8(1) : request.readUIntBE(2, header - 2);
    let body = request.subarray(header, header + length);
    if (tag === 0x30 || tag === 0xa0) {
        const parts: Array<Buffer> = [];
        while (body.length > 0) {
            const next = body.readUInt8(1) < 0x80 ? 2 : 2 + (body.readUInt8(1) & 0x7f);
            const size = next === 2 ? body.readUInt8(1) : body.readUIntBE(2, next - 2);
            parts.push(snmpAnswer(body.subarray(0, next + size)));
            body = body.subarray(next + size);
        }
        body = Buffer.concat(parts);
    } else if (tag === 0x05) {
        return Buffer.from([0x02, 0x01, 0x07]);
    }
    return Buffer.concat([Buffer.from([tag === 0xa0 ? 0xa2 : tag, 0x82, body.length >> 8, body.length & 0xff]), body]);
}
const snmp = await udp(snmpAnswer);

const types = {
    ping: [0, 50, 200],
    port: [tcp.port, 200, 1000],
    dns: [dns, 200, 1000],
    snmp: [snmp, 200, 1000],
    websocket: [web.port, 200, 1000],
};
const results: Record<string, Array<any>> = {};
const seen = new Set<string>();
for (let round = 0; round < Number(rounds); round++) {
    for (const [type, [port, warmup, measured]] of Object.entries(types)) {
        for (const side of round % 2 ? ["after", "before"] : ["before", "after"]) {
            const counts = [warmup!, measured!].map((count) => String(Math.max(10, Math.round(count * Number(scale)))));
            const child = Bun.spawn(["bun", "out/child.ts", type, String(port), side, ...counts], {
                cwd: `${root}/${side}`,
                stderr: "pipe",
                stdout: "pipe",
            });
            const [text, errors] = await Promise.all([
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
            ]);
            if ((await child.exited) !== 0) {
                console.log("FAILED", type, side, errors.slice(0, 800), text.slice(-400));
                continue;
            }
            const result = JSON.parse(text.trim().split("\n").at(-1)!);
            (results[`${type} ${side}`] ??= []).push(result);
            if (!seen.has(`${type} ${side}`)) {
                seen.add(`${type} ${side}`);
                console.log("first", type, side, JSON.stringify(result.first));
            }
        }
    }
}
const median = (values: Array<number>) => values.toSorted((a, b) => a - b)[values.length >> 1]!;
for (const [name, runs] of Object.entries(results)) {
    const cells = ["cpuPerCheck", "duration", "rss"].map((key) => {
        const values = runs.map((run) => run[key] as number);
        return `${key} ${median(values).toFixed(3)} (${Math.min(...values).toFixed(3)}-${Math.max(...values).toFixed(3)})`;
    });
    console.log(name.padEnd(18), ...cells);
}
process.exit(0);
```

## child.ts

```ts
import { readFileSync } from "node:fs";

const [type = "", port = "", side = "", warmup = "200", measured = "1000"] = process.argv.slice(2);
const host = "127.0.0.1";
const target = Number(port);
const oid = "1.3.6.1.2.1.1.1.0";
let run: () => Promise<unknown>;

// The server has Effect loaded on both sides.
await import("effect/Effect");
await import("effect/Schema");

if (side === "after") {
    const Effect = await import("effect/Effect");
    const { prepareCheck } = await import("@/server/monitor-types/check");
    let check: any;
    let row: Record<string, unknown>;
    if (type === "ping") {
        check = (await import("../src/server/monitor-types/ping.ts" as string)).pingCheck;
        row = {
            hostname: host,
            ping_count: 1,
            ping_numeric: true,
            ping_per_request_timeout: 2,
            packet_size: 56,
            timeout: 10,
        };
    } else if (type === "port") {
        const { makePortCheck } = await import("../src/server/monitor-types/tcp.ts" as string);
        check = makePortCheck({ observe: async () => {} });
        row = {
            id: 1,
            name: "p",
            url: null,
            hostname: host,
            port: target,
            timeout: 10,
            expected_tls_alert: null,
            smtp_security: null,
            expiry_notification: false,
            ignore_tls: false,
            tls_cert: null,
            tls_key: null,
            tls_ca: null,
        };
    } else if (type === "dns") {
        const { makeDnsCheck } = await import("../src/server/monitor-types/dns.ts" as string);
        const { Sqlite } = await import("@/server/services/sqlite");
        check = await Effect.runPromise(
            Effect.provideService(makeDnsCheck as any, Sqlite, { exec: () => Effect.void } as any) as any
        );
        row = {
            id: 1,
            hostname: "shop.test",
            port: target,
            dns_resolve_server: host,
            dns_resolve_type: "A",
            dns_last_result: "Records: 127.0.0.1",
            conditions: "[]",
            timeout: 10,
        };
    } else if (type === "snmp") {
        check = (await import("../src/server/monitor-types/snmp.ts" as string)).snmpCheck;
        row = {
            hostname: host,
            port: target,
            timeout: 10,
            maxretries: 0,
            snmp_version: "2c",
            snmp_v3_username: null,
            radius_password: "public",
            snmp_oid: oid,
            json_path: "$",
            json_path_operator: "!=",
            expected_value: "",
        };
    } else {
        check = (await import("../src/server/monitor-types/websocket-upgrade.ts" as string)).webSocketCheck;
        row = {
            url: `ws://${host}:${target}`,
            timeout: 10,
            accepted_statuscodes_json: '["1000"]',
            headers: null,
            auth_method: null,
            basic_auth_user: null,
            basic_auth_pass: null,
            bearer_token: null,
            oauth_token_url: null,
            oauth_client_id: null,
            oauth_client_secret: null,
            oauth_scopes: null,
            oauth_audience: null,
            oauth_auth_method: null,
            ws_subprotocol: "",
            ws_ignore_sec_websocket_accept_header: false,
        };
    }
    const prepared = prepareCheck(check);
    run = () => Effect.runPromise(prepared(row));
} else if (type === "ping") {
    const { ping } = await import("../src/server/ping.ts" as string);
    run = async () => ({ ping: await ping(host, 1, "", true, 56, 10, 2) });
} else {
    const file = { port: "tcp", dns: "dns", snmp: "snmp", websocket: "websocket-upgrade" }[type];
    const module: any = await import(`../src/server/monitor-types/${file}.ts`);
    const Type: any = Object.values(module).find(
        (item) => typeof item === "function" && /MonitorType$/.test((item as any).name)
    );
    const instance = new Type({ exec: async () => {} });
    const monitor = {
        id: 1,
        hostname: type === "dns" ? "shop.test" : host,
        port: target,
        timeout: 10,
        maxretries: 0,
        expected_tls_alert: null,
        smtpSecurity: null,
        isEnabledExpiryNotification: () => false,
        getIgnoreTls: () => false,
        dns_resolve_server: host,
        dns_resolve_type: "A",
        dns_last_result: "Records: 127.0.0.1",
        conditions: "[]",
        snmpVersion: "2c",
        radiusPassword: "public",
        snmpOid: oid,
        jsonPath: "$",
        jsonPathOperator: "!=",
        expectedValue: "",
        url: `ws://${host}:${target}`,
        accepted_statuscodes_json: '["1000"]',
        headers: null,
        authMethod: null,
        wsSubprotocol: "",
        wsIgnoreSecWebsocketAcceptHeader: false,
    };
    run = async () => {
        const beat: Record<string, unknown> = {};
        await instance.check(monitor, beat, { certificates: { observe: async () => {} } });
        return beat;
    };
}

// CPU of this process and of the programs it has waited for, so that ping counts.
const cpuMs = () => {
    const fields = readFileSync("/proc/self/stat", "utf8").split(") ")[1]!.split(" ");
    return (Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14])) * 10;
};
const batch = async (count: number) => {
    for (let i = 0; i < count; i += 10) await Promise.all(Array.from({ length: 10 }, run));
};
const first = await run();
await batch(Number(warmup));
const cpu = cpuMs();
await batch(Number(measured));
const cpuPerCheck = (cpuMs() - cpu) / Number(measured);
const times: Array<number> = [];
for (let i = 0; i < 50; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
}
Bun.gc(true);
await Bun.sleep(300);
Bun.gc(true);
const duration = times.toSorted((a, b) => a - b)[25];
console.log(JSON.stringify({ cpuPerCheck, duration, rss: process.memoryUsage.rss() / 2 ** 20, first }));
process.exit(0);
```
