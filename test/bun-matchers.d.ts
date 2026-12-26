import type { MatchersBuiltin } from "bun:test";

type ItemOf<T> = T extends Iterable<infer Item> ? Item : T;
type KeyOf<T> = [keyof T] extends [never] ? PropertyKey : keyof T;

/** The matchers with several signatures, which a mapped type would reduce to the last one. */
interface OverloadedMatchers<T> {
    toBe(expected: T): Promise<void>;
    toBe<X = T>(expected: NoInfer<X>): Promise<void>;
    toEqual(expected: T): Promise<void>;
    toEqual<X = T>(expected: NoInfer<X>): Promise<void>;
    toStrictEqual(expected: T): Promise<void>;
    toStrictEqual<X = T>(expected: NoInfer<X>): Promise<void>;
    toBeOneOf(expected: Iterable<T>): Promise<void>;
    toBeOneOf<X = T>(expected: NoInfer<Iterable<X>>): Promise<void>;
    toContain(expected: ItemOf<T>): Promise<void>;
    toContain<X = T>(expected: NoInfer<ItemOf<X>>): Promise<void>;
    toContainEqual(expected: ItemOf<T>): Promise<void>;
    toContainEqual<X = T>(expected: NoInfer<ItemOf<X>>): Promise<void>;
    toContainKey(expected: KeyOf<T>): Promise<void>;
    toContainKey<X = T>(expected: NoInfer<KeyOf<X>>): Promise<void>;
    toContainKeys(expected: Array<KeyOf<T>>): Promise<void>;
    toContainKeys<X = T>(expected: Array<NoInfer<KeyOf<X>>>): Promise<void>;
    toContainAllKeys(expected: Array<KeyOf<T>>): Promise<void>;
    toContainAllKeys<X = T>(expected: Array<NoInfer<KeyOf<X>>>): Promise<void>;
    toContainAnyKeys(expected: Array<KeyOf<T>>): Promise<void>;
    toContainAnyKeys<X = T>(expected: Array<NoInfer<KeyOf<X>>>): Promise<void>;
    toMatchSnapshot(hint?: string): Promise<void>;
    toMatchSnapshot(...args: Parameters<MatchersBuiltin["toMatchSnapshot"]>): Promise<void>;
    toMatchInlineSnapshot(value?: string): Promise<void>;
    toMatchInlineSnapshot(...args: Parameters<MatchersBuiltin["toMatchInlineSnapshot"]>): Promise<void>;
}

type Modifier = "not" | "resolves" | "rejects";

type PlainMatchers<T> = {
    [Name in Exclude<keyof MatchersBuiltin<T>, keyof OverloadedMatchers<T> | Modifier>]: (
        ...args: Parameters<MatchersBuiltin<T>[Name]>
    ) => Promise<void>;
};

/** What the matchers become behind `resolves` or `rejects`: they return a promise. */
interface SettledMatchers<T> extends OverloadedMatchers<T>, PlainMatchers<T> {
    not: SettledMatchers<unknown>;
    resolves: SettledMatchers<Awaited<T>>;
    rejects: SettledMatchers<unknown>;
}

// The types of Bun 1.5.0 say this themselves. Remove this file with the update of `@types/bun` to that version.
declare module "bun:test" {
    interface Matchers<T> {
        resolves: SettledMatchers<Awaited<T>>;
        rejects: SettledMatchers<unknown>;
    }
}
