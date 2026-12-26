import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import httpClient from "@/server/http-client";
import { AppConfig } from "@/server/services/app-config";
import { logModule } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";

const INTERVAL = "48 hours";
const LATEST_RELEASE_URL = "https://api.github.com/repos/iglo-tech/iglo.monitor/releases/latest";

const decodeRelease = Schema.decodeUnknownOption(Schema.Struct({ tag_name: Schema.String }));

/** Looks for a newer version of the app, unless the settings turn that off. */
export class VersionChecker extends Context.Service<
    VersionChecker,
    {
        /** Null until a check has found one. */
        readonly latestVersion: Effect.Effect<string | null>;
        /** Checks now and every 48 hours, until the services end. It does not wait for the first check. */
        readonly start: Effect.Effect<void>;
    }
>()("iglo.monitor/VersionChecker") {
    static readonly layer = Layer.effect(
        VersionChecker,
        Effect.gen(function* () {
            const { pretendUpdateExists } = yield* AppConfig;
            const settings = yield* SettingsStore;
            const scope = yield* Effect.scope;
            const latest = yield* Ref.make<string | null>(null);

            const check = Effect.gen(function* () {
                if ((yield* settings.read("checkUpdate")) === false) {
                    return;
                }
                yield* Effect.logDebug("Retrieving latest versions");
                const { data } = yield* Effect.tryPromise((interruption) =>
                    httpClient.get(LATEST_RELEASE_URL, { interruption })
                );
                const release = decodeRelease(pretendUpdateExists ? { tag_name: "v1000.0.0" } : data);
                if (Option.isSome(release)) {
                    yield* Ref.set(latest, release.value.tag_name.replace(/^v/, ""));
                }
            }).pipe(
                Effect.catch(() => Effect.logInfo("Failed to check for new versions")),
                Effect.annotateLogs(logModule("update-checker"))
            );

            return VersionChecker.of({
                latestVersion: Ref.get(latest),
                // Each check has a fiber of its own, so a slow one does not delay the next.
                start: Effect.forkIn(check, scope).pipe(
                    Effect.repeat(Schedule.fixed(INTERVAL)),
                    Effect.forkIn(scope),
                    Effect.asVoid
                ),
            });
        })
    );
}
