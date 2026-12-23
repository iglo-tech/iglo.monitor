import { describe, expect, test } from "bun:test";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createDataDirectory, freePort, startServer } from "@/../test/integration-test/server-process";

const fixtures = path.join(import.meta.dirname, "contracts/fixtures");
const cert = path.join(fixtures, "stub.crt");
const key = path.join(fixtures, "stub.key");
const passphrase = "correct horse";

// The DOM type of the constructor does not know Bun's `tls` option.
const connect: (target: typeof WebSocket, args: [string, Bun.WebSocketOptions]) => WebSocket = Reflect.construct;

function encryptedKey(directory: string) {
    const file = path.join(directory, "encrypted.key");
    const pem = createPrivateKey(fs.readFileSync(key)).export({
        type: "pkcs8",
        format: "pem",
        cipher: "aes-256-cbc",
        passphrase,
    });
    fs.writeFileSync(file, pem);
    return file;
}

function firstFrame(url: string) {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const socket = connect(WebSocket, [url, { tls: { rejectUnauthorized: false } }]);
    socket.addEventListener("message", ({ data }) => resolve(JSON.parse(String(data))));
    socket.addEventListener("close", ({ code }) => reject(new Error(`The socket closed with ${code}`)));
    return promise.finally(() => socket.close());
}

async function expectHttps(port: number) {
    const response = await fetch(`https://127.0.0.1:${port}/dashboard`, { tls: { rejectUnauthorized: false } });
    expect(response.status).toBe(200);
    expect(await firstFrame(`wss://127.0.0.1:${port}/ws`)).toMatchObject({ type: "event" });

    const plain = await fetch(`http://127.0.0.1:${port}/dashboard`).then(
        ({ status }) => status,
        () => "refused"
    );
    expect(plain).not.toBe(200);
}

describe("HTTPS listener", () => {
    test.concurrent("serves HTTPS and WSS with the key and certificate from the arguments", async () => {
        const { directory } = createDataDirectory();
        const port = freePort();
        await using server = startServer(directory, port, { args: [`--ssl-key=${key}`, `--ssl-cert=${cert}`] });
        await server.waitFor(`https://127.0.0.1:${port}`);

        await expectHttps(port);
    }, 40_000);

    test.concurrent("serves HTTPS with an encrypted key and its passphrase from the environment", async () => {
        const { directory } = createDataDirectory();
        const port = freePort();
        await using server = startServer(directory, port, {
            env: {
                IGLO_MONITOR_SSL_KEY: encryptedKey(directory),
                IGLO_MONITOR_SSL_CERT: cert,
                IGLO_MONITOR_SSL_KEY_PASSPHRASE: passphrase,
            },
        });
        await server.waitFor(`https://127.0.0.1:${port}`);

        await expectHttps(port);
    }, 40_000);

    test.concurrent("serves HTTPS from the generic variables", async () => {
        const { directory } = createDataDirectory();
        const port = freePort();
        await using server = startServer(directory, port, {
            env: {
                IGLO_MONITOR_SSL_KEY: "",
                IGLO_MONITOR_SSL_CERT: "",
                IGLO_MONITOR_SSL_KEY_PASSPHRASE: "",
                SSL_KEY: encryptedKey(directory),
                SSL_CERT: cert,
                SSL_KEY_PASSPHRASE: passphrase,
            },
        });
        await server.waitFor(`https://127.0.0.1:${port}`);

        await expectHttps(port);
    }, 40_000);

    test.concurrent("stays off when the variables are empty", async () => {
        const { directory } = createDataDirectory();
        const port = freePort();
        await using server = startServer(directory, port, {
            env: { IGLO_MONITOR_SSL_KEY: "", IGLO_MONITOR_SSL_CERT: "", SSL_KEY: "", SSL_CERT: "" },
        });
        await server.waitFor(`http://127.0.0.1:${port}`);

        expect((await fetch(`http://127.0.0.1:${port}/dashboard`)).status).toBe(200);
    }, 40_000);

    // The executable has no development mode, so it never logs the arguments.
    test.concurrent.each(["production", "development"])(
        "keeps secrets out of the %s output",
        async (mode) => {
            const { directory } = createDataDirectory();
            await using server = startServer(directory, freePort(), {
                args: ["--ssl-key-passphrase=secret-one", "--ssl-key-passphrase", "secret-two"],
                env: { NODE_ENV: mode, IGLO_MONITOR_SSL_KEY_PASSPHRASE: "secret-three" },
            });
            await server.waitFor("Listening on");

            expect(server.output.text).not.toMatch(/secret-(one|two|three)/);
            if (mode === "development" && !process.env.IGLO_MONITOR_BINARY) {
                expect(server.output.text).toContain('"ssl-key-passphrase": "[redacted]"');
            }
        },
        40_000
    );

    test.concurrent("keeps the passphrase out of the output and error.log when it is wrong", async () => {
        const { directory } = createDataDirectory();
        await using server = startServer(directory, freePort(), {
            args: [`--ssl-key=${encryptedKey(directory)}`, `--ssl-cert=${cert}`, "--ssl-key-passphrase=secret-wrong"],
            env: { NODE_ENV: "development" },
        });

        expect(await server.exit()).toBe(1);
        expect(server.output.text).not.toContain("secret-wrong");
        expect(fs.readFileSync(path.join(directory, "error.log"), "utf8")).not.toContain("secret-wrong");
    }, 40_000);
});

describe("a server with unusable HTTPS options says why and exits with 1", () => {
    const cases: Array<[string, (directory: string) => Array<string>, string]> = [
        [
            "a key file that does not exist",
            (directory) => [`--ssl-key=${path.join(directory, "missing.key")}`, `--ssl-cert=${cert}`],
            "Cannot read the --ssl-key file: ENOENT",
        ],
        [
            "a certificate file that does not exist",
            (directory) => [`--ssl-key=${key}`, `--ssl-cert=${path.join(directory, "missing.crt")}`],
            "Cannot read the --ssl-cert file: ENOENT",
        ],
        [
            "an empty certificate file",
            (directory) => {
                const file = path.join(directory, "empty.crt");
                fs.writeFileSync(file, "");
                return [`--ssl-key=${key}`, `--ssl-cert=${file}`];
            },
            "The --ssl-cert file is empty",
        ],
        [
            "a key file that is not a key",
            () => [`--ssl-key=${cert}`, `--ssl-cert=${cert}`],
            "The --ssl-key file is not a valid key",
        ],
        [
            "a certificate file that is not a certificate",
            () => [`--ssl-key=${key}`, `--ssl-cert=${key}`],
            "The --ssl-cert file is not a valid certificate",
        ],
        [
            "a wrong passphrase",
            (directory) => [`--ssl-key=${encryptedKey(directory)}`, `--ssl-cert=${cert}`, "--ssl-key-passphrase=wrong"],
            "The --ssl-key file is not a valid key, or the passphrase is wrong",
        ],
        [
            "a key of another certificate",
            (directory) => {
                const file = path.join(directory, "other.key");
                const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
                fs.writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }));
                return [`--ssl-key=${file}`, `--ssl-cert=${cert}`];
            },
            `other.key does not belong to the --ssl-cert file ${cert}`,
        ],
        ["empty options", () => ["--ssl-key=", "--ssl-cert="], "--ssl-key needs a value"],
        ["an empty certificate option", () => [`--ssl-key=${key}`, "--ssl-cert="], "--ssl-cert needs a value"],
        ["a key option without a value", () => ["--ssl-key", `--ssl-cert=${cert}`], "--ssl-key needs a value"],
        [
            "an empty passphrase option",
            () => [`--ssl-key=${key}`, `--ssl-cert=${cert}`, "--ssl-key-passphrase="],
            "--ssl-key-passphrase needs a value",
        ],
        ["a key without a certificate", () => [`--ssl-key=${key}`], "HTTPS needs a file path in both"],
        ["a certificate without a key", () => [`--ssl-cert=${cert}`], "HTTPS needs a file path in both"],
    ];

    test.concurrent.each(cases)(
        "%s",
        async (_name, createArgs, message) => {
            const { directory } = createDataDirectory();
            await using server = startServer(directory, freePort(), { args: createArgs(directory) });

            expect(await server.exit()).toBe(1);
            expect(server.output.text).toContain(message);
            expect(server.output.text).not.toContain("Listening on");
            expect(fs.readFileSync(path.join(directory, "error.log"), "utf8")).toContain(message);
        },
        40_000
    );
});
