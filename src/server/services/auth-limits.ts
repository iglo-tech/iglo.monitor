import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { limitedAddress } from "@/server/client-address";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { CredentialRateLimiter, KeyedRateLimiter } from "@/server/rate-limiter";
import { logModule } from "@/server/services/logging";

export class TooManyAttempts extends Schema.TaggedError<TooManyAttempts>()("TooManyAttempts", {
    message: Schema.String,
}) {}

export class ServerBusy extends Schema.TaggedError<ServerBusy>()("ServerBusy", { message: Schema.String }) {}

const MAX_WAIT = "10 seconds";
const MAX_WAITING_LOGINS = 20;

const isBusy = Effect.fail(new ServerBusy({ message: "The server is busy. Try again in a moment." }));

interface Turns {
    readonly places: number;
    readonly maxWaiting: number;
    readonly gate: DatabaseMaintenance["Service"];
    /** Ends when the server stops. */
    readonly stopping: Deferred.Deferred<void>;
}

/**
 * Runs a few checks at once, because a check takes much time and memory. The others wait for a limited time, or until
 * `giveUp` fails, or until the server stops. If too many wait, the next one is refused at once. A check that already runs
 * cannot be stopped, and keeps its place until it is done.
 *
 * The wait does not hold up the maintenance of the database, so `check` has to read what it needs.
 */
function makeTurns({ places, maxWaiting, gate, stopping }: Turns) {
    const semaphore = Semaphore.makeUnsafe(places);
    /** Those that wait and those that run. */
    let present = 0;
    const enter = Effect.suspend(() => {
        if (present >= places + maxWaiting) {
            return isBusy;
        }
        present += 1;
        return Effect.void;
    });
    const refuseAtStop = Effect.suspend(() => (Deferred.isDoneUnsafe(stopping) ? isBusy : Effect.void));
    const leave = Effect.sync(() => {
        present -= 1;
    });
    const refusals = [Effect.andThen(Effect.sleep(MAX_WAIT), isBusy), Effect.andThen(Deferred.await(stopping), isBusy)];
    return <A, E, R, Reason = never>(
        check: Effect.Effect<A, E, R>,
        giveUp: Effect.Effect<never, Reason> = Effect.never
    ): Effect.Effect<A, E | Reason | ServerBusy, R> => {
        const checkPresence = Effect.raceFirst(giveUp, Effect.void);
        return Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
                yield* refuseAtStop;
                yield* enter;
                const hasPlace = yield* Deferred.make<void>();
                // Its own fiber holds the place, so that the place is free again however the wait or the check ends.
                const holder = yield* Effect.forkChild(
                    Effect.interruptible(
                        semaphore.withPermit(Effect.andThen(Deferred.succeed(hasPlace, undefined), Effect.never))
                    )
                );
                return yield* restore(
                    gate.outside(Effect.raceAllFirst([giveUp, Deferred.await(hasPlace), ...refusals]))
                ).pipe(
                    // The client may have left, or the server may stop, since maintenance began.
                    Effect.andThen(checkPresence),
                    Effect.andThen(refuseAtStop),
                    Effect.andThen(check),
                    Effect.tap(checkPresence),
                    Effect.ensuring(Effect.andThen(Fiber.interrupt(holder), leave))
                );
            })
        );
    };
}

/** Who sent an event. A client that was logged in automatically has no session. */
export interface ClientLogin {
    readonly userID: number;
    readonly sessionID: string | null;
}

const keyOf = ({ userID, sessionID }: ClientLogin) => sessionID ?? `account ${userID}`;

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
        /**
         * Counts a password that a logged-in client gives again. Each session has its own limit, so that neither a login
         * nor another session can block it. A higher one for all sessions of the account limits those that come and go.
         */
        tryClient(login: ClientLogin): Effect.Effect<void, TooManyAttempts>;
        forgetClient(login: ClientLogin): Effect.Effect<void>;
        /** Runs the password check of a login, two at once. Only a few may wait. */
        readonly inLoginTurn: ReturnType<typeof makeTurns>;
        /** Runs the password check of a logged-in client, one at once. It never waits for a login. */
        readonly inAccountTurn: ReturnType<typeof makeTurns>;
        /** Refuses the checks that wait and all later ones. Those that run go on. */
        readonly endAtStop: Effect.Effect<void>;
    }
>()("iglo.monitor/services/AuthLimits") {
    static readonly layer = Layer.effect(
        AuthLimits,
        Effect.gen(function* () {
            const gate = yield* DatabaseMaintenance;
            const stopping = yield* Deferred.make<void>();
            const logins = new CredentialRateLimiter({
                tokensPerInterval: 20,
                // 60 a minute, but not all of them at once.
                source: { tokensPerInterval: 20, intervalMs: 20_000 },
            });
            const accounts = new KeyedRateLimiter({ tokensPerInterval: 30 });

            const clients = new CredentialRateLimiter({
                tokensPerInterval: 30,
                source: { tokensPerInterval: 120 },
            });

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
                tryLogin: (username, address) => attempt((now) => logins.take(username, limitedAddress(address), now)),
                forgetLogins: (username) => Effect.sync(() => logins.reset(username)),
                tryAccount: (userID) => attempt((now) => accounts.take(String(userID), now)),
                forgetAccount: (userID) => Effect.sync(() => accounts.reset(String(userID))),
                tryClient: (login) => attempt((now) => clients.take(keyOf(login), String(login.userID), now)),
                forgetClient: (login) => Effect.sync(() => clients.reset(keyOf(login))),
                inLoginTurn: makeTurns({ places: 2, maxWaiting: MAX_WAITING_LOGINS, gate, stopping }),
                inAccountTurn: makeTurns({ places: 1, maxWaiting: Infinity, gate, stopping }),
                endAtStop: Effect.asVoid(Deferred.succeed(stopping, undefined)),
            });
        })
    );
}
