import { expect, test } from "bun:test";
import jwt from "@/server/jwt";
import jwtDecode from "@/util/jwt-decode";

test.each(["admin", "Łukasz", "zażółć gęślą jaźń", "🦊 fox", "用户", "a", "ab", "abc"])(
    "reads the user name %s from a token of the server",
    (username) => {
        expect(jwtDecode(jwt.sign({ username }, "secret")).username).toBe(username);
    }
);

test("refuses a value that is not a token", () => {
    expect(() => jwtDecode("autoLogin")).toThrow("Invalid token");
});
