import { until } from "@/../test/integration-test/contracts/harness";
import { RecordingProxy } from "@/../test/integration-test/contracts/recording-proxy";
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { inspectRemoteCertificate } from "@/server/tls-cert";

const fixtures = path.join(import.meta.dirname, "../integration-test/contracts/fixtures");
const read = (name: string) => ({
    cert: fs.readFileSync(path.join(fixtures, `${name}.crt`), "utf8"),
    key: fs.readFileSync(path.join(fixtures, `${name}.key`), "utf8"),
});
/** One certificate is valid for `localhost` only and one for `127.0.0.1` only. Both are trusted. */
const certificates = { name: read("proxy-name"), address: read("proxy-address") };

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-proxy-tunnel-"));
const trusted = path.join(directory, "trusted.crt");
beforeAll(() => fs.writeFileSync(trusted, certificates.name.cert + certificates.address.cert));
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

/** Reads the certificate of `target` through an HTTPS proxy, in a process that checks certificates. */
async function inspect(
    host: string,
    proxyCertificate: keyof typeof certificates,
    target: string,
    siteCertificate: keyof typeof certificates
) {
    const site = { hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") };
    const secure = Bun.serve({ ...site, tls: certificates[siteCertificate] });
    const plain = Bun.serve(site);
    const proxy = new RecordingProxy("https", { secure, plain }, certificates[proxyCertificate]);
    const port = await proxy.listen();
    const child = Bun.spawn(
        [process.execPath, path.join(import.meta.dirname, "proxy-tunnel-client.ts"), host, String(port), target],
        { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: trusted }, stdout: "pipe", stderr: "inherit" }
    );
    const output = await new Response(child.stdout).text();
    proxy.stop();
    await Promise.all([secure.stop(true), plain.stop(true)]);
    const result: unknown = JSON.parse(output.slice(output.lastIndexOf("\n") + 1));
    return { result, requests: proxy.requests };
}

test.each([
    ["localhost", "name", "localhost", "name", true],
    ["localhost", "name", "other.test", "name", false],
    // The address of the site is neither the host of the proxy nor `localhost`.
    ["localhost", "name", "127.0.0.1", "address", true],
    ["localhost", "name", "127.0.0.1", "name", false],
    ["127.0.0.1", "address", "192.0.2.1", "address", false],
] as const)(
    "an HTTPS proxy at %s with a certificate for its %s opens a tunnel to %s, which has one for its %s",
    async (host, proxyCertificate, target, siteCertificate, valid) => {
        const { result, requests } = await inspect(host, proxyCertificate, target, siteCertificate);
        expect(result).toMatchObject({ inspected: { valid } });
        expect(requests).toEqual([`CONNECT ${target}:443 true`]);
    },
    30_000
);

test.each([
    ["localhost", "address", "127.0.0.1"],
    ["127.0.0.1", "name", "localhost"],
] as const)(
    "an HTTPS proxy at %s with a certificate for the target only gets no credentials",
    async (host, proxyCertificate, target) => {
        const { result, requests } = await inspect(host, proxyCertificate, target, "name");
        expect(result).toEqual({ error: expect.stringMatching(/certificate|altname/i) });
        expect(requests).toEqual([]);
    },
    30_000
);

test("a site that keeps sending does not keep the connection of the inspection open", async () => {
    let opened = 0;
    let closed = 0;
    const server = tls.createServer({ ...certificates.name, allowHalfOpen: true }, (socket) => {
        opened++;
        const sending = setInterval(() => socket.write("x"), 20);
        socket.on("error", () => socket.destroy());
        socket.on("close", () => {
            clearInterval(sending);
            closed++;
        });
    });
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    expect(await inspectRemoteCertificate("localhost", port, 1000)).toMatchObject({ certInfo: expect.anything() });
    await until(() => opened === 1 && closed === 1, "the connection stays open");
    server.close();
}, 30_000);
