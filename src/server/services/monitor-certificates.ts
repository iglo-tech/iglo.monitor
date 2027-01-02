import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { parseJsonSetting } from "@/server/json-setting";
import { STOPPED } from "@/server/notifications/delivery-failed";
import { CertificateRepository } from "@/server/repositories/certificates";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import type { LinkedNotification } from "@/server/repositories/notification-links";
import { areGroupsActive } from "@/server/services/active-groups";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";
import type { SettingsError, StoredValue } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

class NoticeFailed extends Schema.TaggedError<NoticeFailed>()("NoticeFailed", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

export interface Certificate {
    readonly subject?: { readonly CN?: unknown };
    /** Such as "server" or "root CA". Globalping does not say it. */
    readonly certType?: string;
    readonly daysRemaining?: number;
    readonly fingerprint256?: string;
    readonly issuerCertificate?: Certificate | null;
}

/** A certificate as one check has seen it. The pages get `info` as it is stored here. */
export interface SeenCertificate {
    readonly monitorID: number;
    readonly monitorName: string;
    readonly address: unknown;
    readonly info: { readonly certInfo?: Certificate | null };
    readonly wantsNotices: boolean;
    /** Whether the check that saw it was given up on. Its monitor may have been edited since. */
    readonly isStopped?: () => boolean;
}

/** The parts that code which is not rewritten yet provides. */
interface LegacyNotices {
    /** Fails if the service refuses the message or the settings cannot be used. */
    readonly deliver: (settings: unknown, text: string) => Promise<void>;
    /** Reading them takes a while, so they are loaded with the first notice. */
    readonly rootFingerprints: () => Promise<ReadonlySet<string>>;
}

const defaultLimits = [7, 14, 21];

/** The certificate of the site and those of its issuers, up to a root that is known. */
function chainOf(certificate: Certificate, roots: ReadonlySet<string>) {
    const chain: Array<Certificate> = [];
    let next: Certificate | null | undefined = certificate;
    while (next && !(next.fingerprint256 !== undefined && roots.has(next.fingerprint256))) {
        chain.push(next);
        next = next.issuerCertificate;
    }
    return chain;
}

/** Returns whether the service took the notice. */
const deliverWith = (deliver: LegacyNotices["deliver"], { name, config }: LinkedNotification, text: string) =>
    Effect.tryPromise({
        try: async () => deliver(parseJsonSetting(String(config)), text),
        catch: (cause) => new NoticeFailed({ message: errorMessage(cause), cause }),
    }).pipe(
        Effect.as(true),
        Effect.catchTag("NoticeFailed", ({ message, cause }) => {
            // The end of the server is no failure of the service. The notice stays due.
            const report =
                message === STOPPED
                    ? Effect.logDebug(`A cert notification to ${String(name)} was not confirmed: ${message}`)
                    : Effect.logError(`Cannot send cert notification to ${String(name)}`).pipe(
                          Effect.andThen(Effect.logError(cause))
                      );
            return Effect.as(report, false);
        })
    );

/** Stores the certificates of the monitors, and tells their owners before one expires. */
export class MonitorCertificates extends Context.Service<
    MonitorCertificates,
    {
        /** A limit counts as announced as soon as one notification took the notice. */
        observe(seen: SeenCertificate): Effect.Effect<void, SettingsError | SqliteError>;
    }
>()("iglo.monitor/services/MonitorCertificates") {
    static readonly layerFromLegacy = ({ deliver, rootFingerprints }: LegacyNotices) =>
        Layer.effect(
            MonitorCertificates,
            Effect.gen(function* () {
                const sqlite = yield* Sqlite;
                const settings = yield* SettingsStore;
                const certificates = yield* CertificateRepository;
                const links = yield* NotificationLinkRepository;
                const roots = yield* Effect.cached(Effect.promise(rootFingerprints));
                /** The notices that are being sent. A check that replaced a stopped one must not send one again. */
                const underWay = new Set<{ readonly of: string; readonly limit: number }>();

                const readLimits = Effect.gen(function* () {
                    const stored: StoredValue = yield* settings.read("tlsExpiryNotifyDays");
                    if (Array.isArray(stored)) {
                        return stored.map(Number).filter(Number.isFinite);
                    }
                    yield* settings.set("tlsExpiryNotifyDays", defaultLimits, "general");
                    return defaultLimits;
                });

                const announce = Effect.fnUntraced(function* (
                    { monitorID, monitorName, address, info, isStopped = () => false }: SeenCertificate,
                    { subject, certType, daysRemaining }: Certificate,
                    limit: number,
                    notifications: ReadonlyArray<LinkedNotification>
                ) {
                    // Asked before each notice, because a group can be paused while another one is sent.
                    if (
                        isStopped() ||
                        !(yield* areGroupsActive(sqlite, monitorID)) ||
                        (yield* certificates.wasAnnounced(monitorID, limit))
                    ) {
                        return;
                    }
                    const fingerprint = String(info.certInfo?.fingerprint256 ?? "");
                    const of = `${monitorID}:${fingerprint}`;
                    // As with the record, a notice for a tighter limit also stands for this one.
                    if (isStopped() || [...underWay].some((notice) => notice.of === of && notice.limit <= limit)) {
                        return;
                    }
                    const notice = { of, limit };
                    underWay.add(notice);
                    const text = `[${monitorName}][${String(address)}] ${certType ?? ""} certificate ${String(subject?.CN)} will expire in ${daysRemaining} days`;
                    let isSkipped = false;
                    yield* Effect.gen(function* () {
                        const taken = yield* Effect.forEach(notifications, (notification) =>
                            Effect.suspend(() => {
                                isSkipped ||= isStopped();
                                return isSkipped ? Effect.succeed(false) : deliverWith(deliver, notification, text);
                            })
                        );
                        // The record is for all notifications of the monitor. A notice that one of them has not got
                        // because of the stop stays due, and so does one of a stopped check whose certificate cannot be
                        // told from a later one: sent twice is better than never.
                        if (taken.includes(true) && !isSkipped && (fingerprint || !isStopped())) {
                            yield* certificates.recordNotice(monitorID, limit, fingerprint || undefined);
                        }
                    }).pipe(Effect.ensuring(Effect.sync(() => underWay.delete(notice))));
                });

                const notify = Effect.fnUntraced(function* (seen: SeenCertificate, certInfo: Certificate) {
                    const notifications = yield* links.list(seen.monitorID);
                    if (notifications.length === 0) {
                        return;
                    }
                    const chain = chainOf(certInfo, yield* roots);
                    for (const limit of yield* readLimits) {
                        for (const certificate of chain) {
                            if (certificate.daysRemaining !== undefined && certificate.daysRemaining <= limit) {
                                yield* announce(seen, certificate, limit, notifications);
                            }
                        }
                    }
                });

                return MonitorCertificates.of({
                    observe: Effect.fn("MonitorCertificates.observe")(
                        function* (seen: SeenCertificate) {
                            yield* certificates.save(seen.monitorID, JSON.stringify(seen.info));
                            const { certInfo } = seen.info;
                            if (!seen.wantsNotices || !certInfo?.daysRemaining) {
                                return;
                            }
                            // A notice that cannot be handled says nothing about the target, so it fails no check.
                            yield* notify(seen, certInfo).pipe(
                                Effect.catch((error) => Effect.logError("Cannot send cert notification:", error)),
                                Effect.catchDefect((defect) =>
                                    Effect.logError("Cannot send cert notification:", defect)
                                )
                            );
                        },
                        Effect.annotateLogs(logModule("monitor"))
                    ),
                });
            })
        );
}
