import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
    upgrade001UpstreamBaselineData,
    upgrade001UpstreamBaselineSchema,
} from "@/db/schema/upgrades/001-upstream-baseline";
import { upgrade002RemovePublicFeatures } from "@/db/schema/upgrades/002-remove-public-features";
import {
    upgrade003NotificationResendIntervalData,
    upgrade003NotificationResendIntervalSchema,
} from "@/db/schema/upgrades/003-notification-resend-interval";
import { upgrade004HeartbeatColumnsSchema } from "@/db/schema/upgrades/004-heartbeat-columns";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

// Persisted by the first rewrite migration series. Keep the value for existing databases.
export const SCHEMA_VERSION_KEY = "buna_schema_version";
export const LATEST_SCHEMA_VERSION = 4;

type Phase = Effect.Effect<void, SqliteError, Sqlite>;

/**
 * Upgrade recovery notes:
 * - The schema phase runs outside the transaction and may persist if the data phase fails. Its steps can run again.
 * - The data phase and the new SCHEMA_VERSION_KEY are stored together or not at all, including the DDL in it.
 * - On failure: restart to retry.
 * - For severely broken databases: restore from backup or replace with a fresh out/kuma.db.
 */
interface SchemaUpgrade {
    readonly version: number;
    readonly name: string;
    readonly schema?: Phase;
    /** Yields the data phase, because a transaction cannot wait for a module to load. */
    readonly loadData?: Effect.Effect<Phase>;
}

const upgrades: ReadonlyArray<SchemaUpgrade> = [
    {
        version: 1,
        name: "001-upstream-baseline",
        schema: upgrade001UpstreamBaselineSchema,
        loadData: upgrade001UpstreamBaselineData,
    },
    {
        version: 2,
        name: "002-remove-public-features",
        loadData: Effect.succeed(upgrade002RemovePublicFeatures),
    },
    {
        version: 3,
        name: "003-notification-resend-interval",
        schema: upgrade003NotificationResendIntervalSchema,
        loadData: Effect.succeed(upgrade003NotificationResendIntervalData),
    },
    {
        version: 4,
        name: "004-heartbeat-columns",
        schema: upgrade004HeartbeatColumnsSchema,
    },
];

const SettingRow = Schema.Struct({ value: Schema.Unknown });

/** The stored schema version, or null for a database that iglo.monitor has not upgraded yet. */
export const getSchemaVersion = Effect.gen(function* () {
    const sqlite = yield* Sqlite;
    const [setting] = yield* sqlite.getAll(SettingRow, 'SELECT value FROM setting WHERE "key" = ?', [
        SCHEMA_VERSION_KEY,
    ]);
    const version = Number.parseInt(String(setting?.value), 10);
    return Number.isFinite(version) ? version : null;
});

const setSchemaVersion = Effect.fn("setSchemaVersion")(function* (version: number) {
    const sqlite = yield* Sqlite;
    const existing = yield* sqlite.getAll(SettingRow, 'SELECT value FROM setting WHERE "key" = ?', [
        SCHEMA_VERSION_KEY,
    ]);
    yield* existing.length > 0
        ? sqlite.exec('UPDATE setting SET value = ? WHERE "key" = ?', [String(version), SCHEMA_VERSION_KEY])
        : sqlite.exec('INSERT INTO setting ("key", value) VALUES (?, ?)', [SCHEMA_VERSION_KEY, String(version)]);
});

const runUpgrade = Effect.fn("runUpgrade")(function* ({ version, name, schema, loadData }: SchemaUpgrade) {
    const sqlite = yield* Sqlite;
    yield* Effect.logInfo(`Running schema upgrade ${name} (v${version})`);

    if (schema) {
        yield* Effect.logDebug(`Applying schema phase for ${name} (outside the upgrade transaction)`);
        yield* schema;
    }

    const data = loadData ? yield* loadData : Effect.void;
    yield* sqlite
        .transaction(Effect.andThen(data, setSchemaVersion(version)))
        .pipe(
            Effect.tapCause(() =>
                Effect.logError(
                    `Schema upgrade ${name} data phase failed; transaction rolled back (separate schema phase may persist)`
                )
            )
        );
    yield* Effect.logInfo(`Schema upgrade ${name} completed`);
    // SQLite never gives up the thread, so without a pause a signal would wait until the server listens.
    yield* Effect.yieldNow;
});

/** Brings the database to the latest schema version, one upgrade after another. */
export const runPendingUpgrades = Effect.gen(function* () {
    const stored = yield* getSchemaVersion;
    if (stored === null) {
        yield* Effect.logInfo(`No ${SCHEMA_VERSION_KEY} found; treating database as upstream Uptime Kuma 2.x baseline`);
    }
    const current = stored ?? 0;
    yield* Effect.forEach(
        upgrades.filter(({ version }) => version > current),
        runUpgrade,
        { discard: true }
    );
}).pipe(Effect.annotateLogs(logModule("db")));
