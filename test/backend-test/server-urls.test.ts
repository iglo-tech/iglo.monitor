import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { externalHosts, logServerUrls } from "@/server/server-urls";
import { layerLoggingWith } from "@/server/services/logging";

async function linesOf(listening: Parameters<typeof logServerUrls>[0]) {
    const lines: Array<string> = [];
    await Effect.runPromise(
        logServerUrls(listening).pipe(
            Effect.provide(
                layerLoggingWith((_module, level, ...parts) => void lines.push(`${level} ${parts.join(" ")}`))
            )
        )
    );
    return lines;
}

test("a chosen host name gives one line, without the usual port of its protocol", async () => {
    expect(await linesOf({ port: 3001, hostname: "192.0.2.1", isHTTPS: false })).toEqual([
        "info Listening on:  http://192.0.2.1:3001",
    ]);
    expect(await linesOf({ port: 443, hostname: "monitor.test", isHTTPS: true })).toEqual([
        "info Listening on:  https://monitor.test",
    ]);
});

test("a host name that no URL can have is an error in the log, and nothing else fails", async () => {
    const lines = await linesOf({ port: 3001, hostname: "a b", isHTTPS: false });
    expect(lines).toEqual([expect.stringMatching(/^error Error printing server URLs: ./)]);
});

test("without a host name, localhost comes before the addresses of the host", async () => {
    const lines = await linesOf({ port: 3001, hostname: undefined, isHTTPS: false });
    expect(lines.slice(0, 2)).toEqual(["info Listening on:", "info -  http://localhost:3001"]);
    expect(
        externalHosts([
            { address: "2001:db8::1", family: "IPv6", internal: false },
            { address: "198.51.100.7", family: "IPv4", internal: false },
            { address: "127.0.0.1", family: "IPv4", internal: true },
            { address: "192.0.2.1", family: "IPv4", internal: false },
        ])
    ).toEqual(["192.0.2.1", "198.51.100.7", "[2001:db8::1]"]);
});
