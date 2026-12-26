import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FoundRow } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

const StoredRow = Schema.Struct({ id: Schema.Int, info: Schema.Unknown });
/** Everything else in it is only for the pages. */
const StoredInfo = Schema.fromJsonString(
    Schema.Struct({ certInfo: Schema.Struct({ fingerprint256: Schema.optional(Schema.Unknown) }) })
);
const decodeInfo = Schema.decodeUnknownOption(StoredInfo);

const isAnother = (stored: unknown, info: string) =>
    Option.match(Option.all([decodeInfo(stored), decodeInfo(info)]), {
        onNone: () => false,
        onSome: ([before, now]) => before.certInfo.fingerprint256 !== now.certInfo.fingerprint256,
    });

/** The certificate that each monitor saw last, and the notices that were sent about it. */
export class CertificateRepository extends Context.Service<
    CertificateRepository,
    {
        /** `info` is JSON. A certificate with another fingerprint than the stored one is due for all notices again. */
        save(monitorID: number, info: string): Effect.Effect<void, SqliteError>;
        /** Whether a notice for this limit or a tighter one was sent. */
        wasAnnounced(monitorID: number, days: number): Effect.Effect<boolean, SqliteError>;
        /**
         * With `onlyFor`, a fingerprint, nothing is recorded if the monitor is gone or has seen another certificate
         * since, whose notices this one would hold back.
         */
        recordNotice(monitorID: number, days: number, onlyFor?: string): Effect.Effect<void, SqliteError>;
    }
>()("iglo.monitor/repositories/CertificateRepository") {
    static readonly layer = Layer.effect(
        CertificateRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            return CertificateRepository.of({
                save: Effect.fn("CertificateRepository.save")((monitorID: number, info: string) =>
                    sqlite.transaction(
                        Effect.gen(function* () {
                            const [stored] = yield* sqlite.getAll(
                                StoredRow,
                                "SELECT id, info_json AS info FROM monitor_tls_info WHERE monitor_id = ? LIMIT 1",
                                [monitorID]
                            );
                            if (stored === undefined) {
                                yield* sqlite.exec(
                                    "INSERT INTO monitor_tls_info (monitor_id, info_json) VALUES (?, ?)",
                                    [monitorID, info]
                                );
                                return;
                            }
                            if (isAnother(stored.info, info)) {
                                yield* sqlite.exec(
                                    "DELETE FROM notification_sent_history WHERE type = 'certificate' AND monitor_id = ?",
                                    [monitorID]
                                );
                            }
                            yield* sqlite.exec("UPDATE monitor_tls_info SET info_json = ? WHERE id = ?", [
                                info,
                                stored.id,
                            ]);
                        })
                    )
                ),
                wasAnnounced: Effect.fn("CertificateRepository.wasAnnounced")((monitorID: number, days: number) =>
                    Effect.map(
                        sqlite.getAll(
                            FoundRow,
                            `SELECT 1 AS found FROM notification_sent_history
                             WHERE type = 'certificate' AND monitor_id = ? AND days <= ? LIMIT 1`,
                            [monitorID, days]
                        ),
                        (rows) => rows.length > 0
                    )
                ),
                recordNotice: Effect.fn("CertificateRepository.recordNotice")(
                    (monitorID: number, days: number, onlyFor?: string) =>
                        onlyFor === undefined
                            ? sqlite.exec(
                                  `INSERT INTO notification_sent_history (type, monitor_id, days) VALUES ('certificate', ?, ?)
                                   ON CONFLICT DO NOTHING`,
                                  [monitorID, days]
                              )
                            : sqlite.exec(
                                  `INSERT INTO notification_sent_history (type, monitor_id, days)
                                   SELECT 'certificate', monitor.id, ? FROM monitor
                                   JOIN monitor_tls_info ON monitor_tls_info.monitor_id = monitor.id
                                   WHERE monitor.id = ? AND json_extract(info_json, '$.certInfo.fingerprint256') = ?
                                   LIMIT 1
                                   ON CONFLICT DO NOTHING`,
                                  [days, monitorID, onlyFor]
                              )
                ),
            });
        })
    );
}
