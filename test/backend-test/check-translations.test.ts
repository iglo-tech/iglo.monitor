import { describe, test, expect } from "bun:test";
import fs from "node:fs/promises";

const EN_PLACEHOLDER_CONTRACT_SHA256 = "da1f3198d313a778cd4eb8b5dd7f026e4246e3f276e1776739ef12b8c27b52a3";

function extractParams(value: unknown) {
    if (typeof value !== "string") {
        return new Set<string>();
    }

    return new Set(Array.from(value.matchAll(/\{([^}]+)\}/g), (match) => match[1]));
}

const inCodeUnitOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

describe("English translation data contract", () => {
    test("en.json translations preserve placeholder parameters", async () => {
        const enTranslations = JSON.parse(await fs.readFile("src/lang/en.json", "utf8"));
        const contract = Object.entries(enTranslations)
            .map(([key, value]): [string, Array<string>] => [key, [...extractParams(value)].sort(inCodeUnitOrder)])
            .filter(([, params]) => params.length > 0)
            .sort(([a], [b]) => inCodeUnitOrder(a, b));
        const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify(contract)).digest("hex");

        expect(digest).toBe(EN_PLACEHOLDER_CONTRACT_SHA256);
    });
});
