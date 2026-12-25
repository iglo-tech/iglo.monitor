import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FoundRow } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

/** What is known about a domain. Earlier versions also stored text that is not a date. */
const DomainRow = Schema.Struct({ expiry: Schema.Unknown, last_check: Schema.Unknown });

export interface DomainLookup {
    readonly domain: string;
    readonly expiry: string | number | null;
    readonly checkedAt: string;
}

/** An alert about a domain that one notification sends. */
export interface DomainAlertKey {
    readonly domain: string;
    readonly notificationID: number;
    /** The threshold that the domain has reached. */
    readonly days: number;
}

/** The `type` of the alerts of a domain. `notification_sent_history` also has those of certificates. */
const alertPrefix = (domain: string) => `domain:${domain}:`;
const alertType = ({ domain, notificationID }: DomainAlertKey) => alertPrefix(domain) + notificationID;

/** The expiry dates of the domains, and the alerts that were sent about them. */
export class DomainRepository extends Context.Service<
    DomainRepository,
    {
        find(domain: string): Effect.Effect<typeof DomainRow.Type | undefined, SqliteError>;
        /**
         * Stores the result of a lookup. In the same step it forgets the alerts that are due again: all, or those for
         * fewer days than `forget`. So an alert that ends meanwhile is either forgotten or sees the new date.
         */
        saveLookup(lookup: DomainLookup, forget: "all" | number | null): Effect.Effect<void, SqliteError>;
        /** Whether an alert for this threshold or a closer one was sent. */
        wasAlerted(alert: DomainAlertKey): Effect.Effect<boolean, SqliteError>;
        /** Records an alert, unless the domain was renewed: then it expires after `latestExpiry`. */
        recordAlert(alert: DomainAlertKey, monitorID: number, latestExpiry: string): Effect.Effect<void, SqliteError>;
    }
>()("iglo.monitor/repositories/DomainRepository") {
    static readonly layer = Layer.effect(
        DomainRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            const forgetAlerts = (domain: string, forget: "all" | number) => {
                const prefix = alertPrefix(domain);
                return sqlite.exec(
                    "DELETE FROM notification_sent_history WHERE substr(type, 1, ?) = ? AND (? OR days < ?)",
                    [prefix.length, prefix, forget === "all" ? 1 : 0, forget === "all" ? 0 : forget]
                );
            };

            return DomainRepository.of({
                find: Effect.fn("DomainRepository.find")((domain: string) =>
                    Effect.map(
                        sqlite.getAll(DomainRow, "SELECT expiry, last_check FROM domain_expiry WHERE domain = ?", [
                            domain,
                        ]),
                        (rows): typeof DomainRow.Type | undefined => rows[0]
                    )
                ),
                saveLookup: Effect.fn("DomainRepository.saveLookup")(
                    ({ domain, expiry, checkedAt }: DomainLookup, forget: "all" | number | null) =>
                        sqlite.transaction(
                            Effect.gen(function* () {
                                if (forget !== null) {
                                    yield* forgetAlerts(domain, forget);
                                }
                                yield* sqlite.exec(
                                    `INSERT INTO domain_expiry (domain, expiry, last_check) VALUES (?, ?, ?)
                                     ON CONFLICT (domain) DO UPDATE SET
                                         expiry = excluded.expiry,
                                         last_check = excluded.last_check`,
                                    [domain, expiry, checkedAt]
                                );
                            })
                        )
                ),
                wasAlerted: Effect.fn("DomainRepository.wasAlerted")((alert: DomainAlertKey) =>
                    Effect.map(
                        sqlite.getAll(
                            FoundRow,
                            "SELECT 1 AS found FROM notification_sent_history WHERE type = ? AND days <= ? LIMIT 1",
                            [alertType(alert), alert.days]
                        ),
                        (rows) => rows.length > 0
                    )
                ),
                recordAlert: Effect.fn("DomainRepository.recordAlert")(
                    (alert: DomainAlertKey, monitorID: number, latestExpiry: string) =>
                        sqlite.exec(
                            `INSERT INTO notification_sent_history (type, monitor_id, days)
                             SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM domain_expiry WHERE domain = ? AND expiry <= ?)
                             ON CONFLICT DO NOTHING`,
                            [alertType(alert), monitorID, alert.days, alert.domain, latestExpiry]
                        )
                ),
            });
        })
    );
}
