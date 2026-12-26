import type { MatchersBuiltin } from "bun:test";

/** What a matcher becomes behind `resolves` or `rejects`: it returns a promise. */
type SettledMatchers<T> = {
    [Name in keyof MatchersBuiltin<T>]: Name extends "not" | "resolves" | "rejects"
        ? SettledMatchers<T>
        : MatchersBuiltin<T>[Name] extends (...args: infer Args) => void
          ? ((...args: Args) => Promise<void>) & MatchersBuiltin<T>[Name]
          : MatchersBuiltin<T>[Name];
};

// The types of Bun 1.5.0 say this themselves. Remove this file with the update of `@types/bun` to that version.
declare module "bun:test" {
    interface Matchers<T> {
        resolves: SettledMatchers<Awaited<T>>;
        rejects: SettledMatchers<unknown>;
    }
}
