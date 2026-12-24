import { expect, test } from "bun:test";
import { parseJsonSetting } from "@/server/json-setting";

test("parses JSON", () => {
    expect(parseJsonSetting('{"a": [1]}')).toEqual({ a: [1] });
});

test.each([
    ['{"X-Key": fixtureSecret7}', "Unexpected identifier"],
    ['{"X-Key": "fixtureSecret7}', "Unterminated string"],
    ["{'X-Key': 'fixtureSecret7'}", ""],
    ['{"X-Key": "a" "fixtureSecret7"}', "Expected"],
    ["fixtureSecret7", "Unexpected identifier"],
    [String.raw`{"X-Key": "fixture\xSecret7"}`, ""],
])("reports only the reason, case %#", (text, reason) => {
    expect(() => parseJsonSetting(text)).toThrow(`JSON Parse error: ${reason}`);
    try {
        parseJsonSetting(text);
    } catch (error) {
        expect(Bun.inspect(error)).not.toMatch(/fixture|Secret7/);
    }
});
