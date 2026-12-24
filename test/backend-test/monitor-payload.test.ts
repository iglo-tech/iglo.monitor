import { expect, test } from "bun:test";
import { withoutHiddenFields } from "@/util/monitor-payload";

const hosts = [
    { id: 1, dockerType: "tcp", dockerDaemon: "https://127.0.0.1:2376" },
    { id: 2, dockerType: "tcp", dockerDaemon: " HTTPS://127.0.0.1:2376" },
    { id: 3, dockerType: "tcp", dockerDaemon: "http://127.0.0.1:2375" },
    { id: 4, dockerType: "tcp", dockerDaemon: "tcp://127.0.0.1:2376" },
    { id: 5, dockerType: "socket", dockerDaemon: "/var/run/docker.sock" },
    { id: 6, dockerType: "tcp", dockerDaemon: "not an address" },
];

test.each([
    [1, true],
    [2, true],
    [3, false],
    [4, false],
    [5, false],
    [6, false],
    [7, false],
    [null, false],
])("a Docker monitor of host %p keeps that it ignores TLS errors: %p", (host, isKept) => {
    const monitor = { type: "docker", docker_host: host, remote_browser: null, ignoreTls: true };
    expect(withoutHiddenFields(monitor, hosts)).toEqual({ ...monitor, ignoreTls: isKept });
    expect(monitor.ignoreTls).toBe(true);
});

test("other types keep it, but not a Docker host or remote browser they do not use", () => {
    const monitor: Parameters<typeof withoutHiddenFields>[0] = { type: "http", docker_host: 1, remote_browser: 1 };
    expect(withoutHiddenFields({ ...monitor, ignoreTls: true }, hosts)).toEqual({
        type: "http",
        docker_host: null,
        remote_browser: null,
        ignoreTls: true,
    });
});
