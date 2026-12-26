import { expect, test } from "bun:test";
import { checkStatusCode } from "@/server/http-utils";

test.each([
    [200, ["200"], true],
    [201, ["200"], false],
    [299, ["200-299"], true],
    [300, ["200-299"], false],
    [404, ["200-299", "404"], true],
    // Hexadecimal codes can be stored.
    [200, ["0xC8"], true],
    [299, ["0xC8-0x12B"], true],
    [200, ["0x190-499"], false],
    [400, ["0x190-499"], true],
    [200, [" 200 - 299 "], true],
    [200, ["200-"], false],
    [200, ["-200"], false],
    [200, ["200-250-299"], false],
    [200, ["ok"], false],
    [200, [200], false],
    [200, [null, "200"], true],
    [200, [], false],
    [200, null, false],
])("the code %p with the accepted codes %j: %p", (status, accepted, expected) => {
    expect(checkStatusCode(status, accepted)).toBe(expected);
});
