import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { CredentialRateLimiter, KeyedRateLimiter } from "@/server/rate-limiter";
import { logModule } from "@/server/services/logging";

export class TooManyAttempts extends Schema.TaggedError<TooManyAttempts>()("TooManyAttempts", {
    message: Schema.String,
}) {}

/** How often a password or a code may be tried, and how many passwords are checked at once. All connections share the limits. A success ends the penalty. */
export class AuthLimits extends Context.Service<
    AuthLimits,
    {
        /** Counts an attempt to log in with this name from this address, before the password is checked. */
        tryLogin(username: string, address: string): Effect.Effect<void, TooManyAttempts>;
        forgetLogins(username: string): Effect.Effect<void>;
        /** Counts an attempt of an account that is logged in or has given its password. */
        tryAccount(userID: number): Effect.Effect<void, TooManyAttempts>;
        forgetAccount(userID: number): Effect.Effect<void>;
        /** Runs the check of a password, which takes much time and memory, when fewer than two others run. */
        readonly inTurn: <A, E, R>(check: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    }
>()("iglo.monitor/services/AuthLimits") {
    static readonly layer = Layer.sync(AuthLimits, () => {
        const logins = new CredentialRateLimiter({ tokensPerInterval: 20, sourceTokensPerInterval: 60 });
        const checks = Semaphore.makeUnsafe(2);
        const accounts = new KeyedRateLimiter({ tokensPerInterval: 30 });

        const attempt = Effect.fnUntraced(
            function* (take: (now: number) => number): Effect.fn.Return<void, TooManyAttempts> {
                const left = take(Number(yield* Clock.monotonicTimeNanos) / 1_000_000);
                yield* Effect.logInfo(`remaining requests: ${left}`);
                if (left < 0) {
                    return yield* new TooManyAttempts({ message: "Too frequently, try again later." });
                }
            },
            Effect.annotateLogs(logModule("rate-limit"))
        );

        return AuthLimits.of({
            tryLogin: (username, address) => attempt((now) => logins.take(username, address, now)),
            forgetLogins: (username) => Effect.sync(() => logins.reset(username)),
            tryAccount: (userID) => attempt((now) => accounts.take(String(userID), now)),
            forgetAccount: (userID) => Effect.sync(() => accounts.reset(String(userID))),
            inTurn: (check) => checks.withPermit(check),
        });
    });
}
