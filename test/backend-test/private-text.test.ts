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
    ["a number", { token: 48_151_623 }, "Invalid 48151623"],
    ["one line of a key", { privateKey: "-----BEGIN-----\nqwertyuiopas\nzxcvbnmasdfg\n" }, "Bad line zxcvbnmasdfg"],
    ["a value without a telling name", { recipient: "+46 70 000 00 00" }, "Unknown number +46700000000"],
    ["a list", { tokens: ["first", "second"] }, "second expired"],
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
