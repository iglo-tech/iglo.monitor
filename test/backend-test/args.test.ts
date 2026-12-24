import { describe, expect, test } from "bun:test";
import { parseArgs } from "@/server/args";

const parse = (tokens: Array<string>): Record<string, string | boolean> => parseArgs(["bun", "server.ts", ...tokens]);

const cases: Array<[string, Array<string>, Record<string, string | boolean>]> = [
    ["a value after an equals sign", ["--port=3001"], { port: "3001" }],
    ["a value in the next argument", ["--port", "3001"], { port: "3001" }],
    ["a flag without a value", ["--demo"], { demo: true }],
    ["a flag before another option", ["--demo", "--port=1"], { demo: true, port: "1" }],
    ["equals signs inside a value", ["--cloudflared-token=a=b=="], { "cloudflared-token": "a=b==" }],
    ["an empty value", ["--host="], { host: "" }],
    ["the last of repeated options", ["--port=1", "--port=2"], { port: "2" }],
    ["a negative number as a value", ["--port", "-1"], { port: "-1" }],
    ["nothing from words and short options", ["start", "-p", "3001"], {}],
    ["false as text, which counts as set", ["--demo=false"], { demo: "false" }],
];

describe("parseArgs()", () => {
    test.each(cases)("reads %s", (_name, tokens, expected) => {
        expect(parse(tokens)).toEqual(expected);
    });
});
