import { describe, expect, test } from "bun:test";
import { PrivateText } from "@/server/private-text";

type Settings = Parameters<PrivateText["addSetting"]>[0];

function privateTextOf(settings: Settings) {
    const text = new PrivateText();
    text.addSetting(settings);
    return text;
}

const isShown = (settings: Settings, message: string) => !privateTextOf(settings).isIn(message);

const token = "aB3/dE+fG 7&x<";
const encodings: Array<[string, (text: string) => string]> = [
    ["nothing", (text) => text],
    ["percent-encoding", encodeURIComponent],
    ["lower-case percent-encoding", (text) => encodeURIComponent(text).toLowerCase()],
    ["double percent-encoding", (text) => encodeURIComponent(encodeURIComponent(text))],
    ["a form", (text) => new URLSearchParams([["key", text]]).toString()],
    ["HTML", (text) => Bun.escapeHTML(text)],
    ["numeric HTML", (text) => text.replaceAll("&", "&#x26;").replaceAll("<", "&#60;")],
    ["JSON", (text) => JSON.stringify(text)],
    ["JSON in JSON", (text) => JSON.stringify(JSON.stringify({ text }))],
    ["escaped slashes", (text) => text.replaceAll("/", String.raw`\/`).replaceAll("&", String.raw`\u0026`)],
    ["hex", (text) => Buffer.from(text).toString("hex")],
    ["upper case", (text) => text.toUpperCase()],
    ["other spaces", (text) => text.split("").join(" ")],
    ["base64", (text) => Buffer.from(text).toString("base64")],
    ["base64 of a pair", (text) => Buffer.from(`me:${text}`).toString("base64")],
    ["base64 for addresses", (text) => Buffer.from(`user:${text}`).toString("base64url")],
    ["base64 after other characters", (text) => `/api/${Buffer.from(text).toString("base64")}`],
    [
        "wrapped base64",
        (text) =>
            (
                Buffer.from(`me:${text}`)
                    .toString("base64")
                    .match(/.{1,8}/g) ?? []
            ).join("\n"),
    ],
    ["a part of it", (text) => text.slice(0, 11)],
];

test.each(encodings)("finds a value behind %s", (_name, encode) => {
    expect(isShown({ apiKey: token }, `Rejected: ${encode(token)}.`)).toBe(false);
});

const settings: Array<[string, object, string]> = [
    ["an address without a scheme", { endpoint: "host.test:8080/hooks/fixture7?key=other8" }, "No hook fixture7"],
    ["a query value", { endpoint: "https://host.test/a?key=lower" }, "Key lower is unknown"],
    ["a whole path", { endpoint: "https://host.test/a/bcd" }, "Cannot POST /a/bcd"],
    ["a user and password", { endpoint: "https://me:pw-12@host.test/" }, "User me:pw-12 refused"],
    ["an address of another scheme", { targets: "tgram://123abc/chat other://word" }, "Bot 123abc refused"],
    ["JSON inside a text", { customBody: '{"api_key":"short7"}' }, "Invalid short7"],
    ["a text that is not JSON", { customBody: '{"api_key":"short7", {{ msg }}}' }, "Invalid short7"],
    ["a trimmed value", { headers: '{"X-Key": "  abcd  "}' }, "Invalid abcd"],
    ["a short value with a space", { password: "tig er" }, "Value tig er is not valid"],
    ["a number", { token: 48_151_623 }, "Invalid 48151623"],
    ["one line of a key", { privateKey: "-----BEGIN-----\nqwertyuiopas\nzxcvbnmasdfg\n" }, "Bad line zxcvbnmasdfg"],
    ["a value without a telling name", { recipient: "+46 70 000 00 00" }, "Unknown number +46700000000"],
    ["a list", { tokens: ["first", "second"] }, "second expired"],
    ["a value that ends in a question mark", { password: "fixtureSecret7?" }, "Rejected fixtureSecret7?"],
    ["a value with a slash", { password: "fixtureSecret7/x" }, "Rejected fixtureSecret7/x"],
    ["a value with a late slash", { password: "fixtureSecret7abcdefgh/xy" }, "Rejected fixtureSecret7abcdefgh"],
    ["a short value with a slash", { password: "ab1/x?" }, "Rejected ab1/x?"],
    ["a value like a host", { password: "fixture.secret/7" }, "Rejected fixture.secret/7"],
    ["a slash without a telling name", { note: "S3cr3tPass/9" }, "Rejected S3cr3tPass/9"],
    ["a slash in a header", { headers: '{"X-Key":"fixtureSecret7/x"}' }, "Rejected fixtureSecret7"],
    ["a slash in a text", { customBody: '{"api_key":"fixtureSecret7/x", {{ msg }}}' }, "Rejected fixtureSecret7"],
    ["an address after a name", { note: "url=https://host.test/hooks/fixture7" }, "No hook fixture7"],
    ["a random value like a host", { note: "my.fixtureSecret7/part" }, "Rejected my.fixtureSecret7/part"],
    ["a value like an address", { password: "fixtureSecret7://x" }, "Rejected fixtureSecret7://x"],
    ["a random value with the name of an option", { type: "a1b2c3d4e5f6g7" }, "Unknown a1b2c3d4e5f6g7"],
];

test.each(settings)("finds %s", (_name, value, message) => {
    expect(isShown(value, message)).toBe(false);
});

const kept: Array<[string, object, string]> = [
    ["a part of a word", { password: "pass" }, "The password has expired"],
    ["a very short value", { password: "a", token: "1", pin: "abc" }, "Status 1: a token is missing"],
    [
        "a common option",
        { priority: "high", mode: "json", format: "text", retry: 5 },
        "The high priority needs json text",
    ],
    ["a method", { authenticationMethod: "usernamePassword" }, "Wrong username password"],
    ["the host", { endpoint: "https://api.service.test/hooks/fixture7" }, "api.service.test is in maintenance"],
    ["short path words", { endpoint: "https://api.service.test/v2/send" }, "Cannot send, use v2 of the API"],
    ["an ordinary message", { token: "fixture7", chat: "-100200300" }, "Bad Request: chat not found"],
];

describe("shows a message in spite of", () => {
    test.each(kept)("%s", (_name, value, message) => {
        expect(isShown(value, message)).toBe(true);
    });
});

test("the host of a private address is private too", () => {
    const text = new PrivateText();
    text.addPrivateAddress("https://shop.internal/health");

    expect(text.isIn("shop.internal does not answer")).toBe(true);
    expect(text.isIn("The service does not answer")).toBe(false);
});

/** The processor time to compare a text a number of times. Unlike the time on the clock, it leaves out waiting. */
const work = (content: string, times: number) => {
    const start = process.cpuUsage();
    for (let time = 0; time < times; time++) {
        const text = new PrivateText();
        text.addSetting(content, "header");
        if (text.isIn("The service does not answer")) {
            throw new Error("The text was not compared");
        }
    }
    const { user, system } = process.cpuUsage(start);
    return user + system;
};

describe("a long text", () => {
    const contents: Array<[string, (length: number) => string]> = [
        ["one word", (length) => "a".repeat(length)],
        ["words", (length) => "ab ".repeat(length / 3)],
        ["digits", (length) => "7".repeat(length)],
        ["slashes", (length) => "a/".repeat(length / 2)],
        ["escapes", (length) => "%25".repeat(length / 3)],
        ["marks", (length) => "&a://".repeat(length / 5)],
    ];

    test.each(contents)(
        "of %s takes work in proportion to its length",
        (_name, make) => {
            const long = make(48_000);
            const short = make(3000);
            // Both sides read the same amount of text. Work that grows with the square of the length takes 16 times as
            // long for the long text.
            const rounds = Array.from({ length: 7 }, () => ({ long: work(long, 1), short: work(short, 16) }));
            const shortest = (side: "long" | "short") => Math.min(...rounds.map((round) => round[side]));
            expect(shortest("long") / shortest("short")).toBeLessThan(5);
        },
        60_000
    );

    test("in a setting that is read as a whole and in parts is compared", () => {
        const values = Array.from({ length: 1300 }, (_, index) => `v${index * 7919}`);

        expect(isShown({ headers: JSON.stringify({ values: values.join(" ") }) }, "The service does not answer")).toBe(
            true
        );
    });

    test("is not compared, so every message counts", () => {
        const text = new PrivateText();
        text.addText("word ".repeat(100_000));

        expect(text.isIn("The service does not answer")).toBe(true);
    });
});
