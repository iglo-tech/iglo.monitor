import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import passwordHash from "@/server/password-hash";
import { passwordStrength } from "@/server/password-strength";
import { AccountRepository } from "@/server/repositories/accounts";
import { logModule } from "@/server/services/logging";
import type { SqliteError } from "@/server/services/sqlite";

export class SetupRefused extends Schema.TaggedError<SetupRefused>()("SetupRefused", {
    message: Schema.String,
    /** Whether the message is a translation key. */
    msgi18n: Schema.Boolean,
}) {}

const alreadyDone = () =>
    new SetupRefused({
        message: "iglo.monitor has been initialized. If you want to run setup again, please delete the database.",
        msgi18n: false,
    });

/** The first account of a new database. */
export class Setup extends Context.Service<
    Setup,
    {
        /** Whether there was no account when the server started, and `createAccount` has found or created none since. */
        readonly isNeeded: Effect.Effect<boolean>;
        /** Creates the account. Anybody may call it, so only one call at a time gets to hash its password. */
        createAccount(username: unknown, password: unknown): Effect.Effect<void, SetupRefused | SqliteError>;
    }
>()("iglo.monitor/services/Setup") {
    static readonly layer = Layer.effect(
        Setup,
        Effect.gen(function* () {
            const accounts = yield* AccountRepository;
            let isNeeded = yield* accounts.none;
            let isRunning = false;
            if (isNeeded) {
                yield* Effect.logInfo("No user, need setup").pipe(Effect.annotateLogs(logModule("server")));
            }

            const addFirst = Effect.fnUntraced(function* (
                username: string,
                password: string
            ): Effect.fn.Return<void, SetupRefused | SqliteError> {
                const hash = (yield* accounts.none)
                    ? yield* Effect.promise(() => passwordHash.generate(password))
                    : undefined;
                const isAdded = hash !== undefined && (yield* accounts.addFirst(username, hash));
                // Either way there is an account now. Another program may have added it.
                isNeeded = false;
                if (!isAdded) {
                    return yield* alreadyDone();
                }
            });

            return Setup.of({
                isNeeded: Effect.sync(() => isNeeded),
                createAccount: Effect.fn("Setup.createAccount")(function* (
                    username: unknown,
                    password: unknown
                ): Effect.fn.Return<void, SetupRefused | SqliteError> {
                    if (typeof username !== "string" || !username.trim() || username.length > 255) {
                        return yield* new SetupRefused({ message: "Invalid username", msgi18n: false });
                    }
                    if (typeof password !== "string" || passwordStrength(password).value === "Too weak") {
                        return yield* new SetupRefused({ message: "passwordTooWeak", msgi18n: true });
                    }
                    if (!isNeeded || isRunning) {
                        return yield* alreadyDone();
                    }
                    isRunning = true;
                    yield* addFirst(username.trim(), password).pipe(
                        Effect.ensuring(
                            Effect.sync(() => {
                                isRunning = false;
                            })
                        )
                    );
                }),
            });
        })
    );
}
