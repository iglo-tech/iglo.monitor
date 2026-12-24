import { RecordingProxy } from "@/../test/integration-test/contracts/recording-proxy";
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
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
    ["127.0.0.1", "address", "127.0.0.1", "address", true],
    // The certificate of the site is for `localhost`, not for its address.
    ["127.0.0.1", "address", "127.0.0.1", "name", false],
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

test("a site that sends its answer in small pieces does not hold the inspection past its limit", async () => {
    const server = net.createServer((socket) => {
        // The start of a TLS record that is never complete.
        socket.write(Buffer.from([0x16, 0x03, 0x03, 0x40, 0x00]));
        const drip = setInterval(() => socket.write(Buffer.from([0])), 20);
        socket.on("error", () => socket.destroy());
        socket.on("close", () => clearInterval(drip));
    });
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    expect(await inspectRemoteCertificate("localhost", port, 500)).toBeNull();
    server.close();
}, 30_000);
