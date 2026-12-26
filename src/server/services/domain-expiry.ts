import { domainToASCII, domainToUnicode } from "node:url";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD } from "@/constants";
import { parseJsonSetting } from "@/server/json-setting";
import { DomainRepository } from "@/server/repositories/domains";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import type { LinkedNotification } from "@/server/repositories/notification-links";
import { areGroupsActive } from "@/server/services/active-groups";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { Rdap } from "@/server/services/rdap";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

dayjs.extend(utc);

const NO_RDAP_SERVER = "domain_expiry_unsupported_unsupported_tld_no_rdap_endpoint";

/** Why the domain of a monitor cannot be watched. The message is a key of the translations. */
export class DomainUnsupported extends Schema.TaggedError<DomainUnsupported>()("DomainUnsupported", {
    message: Schema.String,
    /** The values of the placeholders. */
    meta: Schema.Struct({
        domain: Schema.optionalKey(Schema.String),
        publicSuffix: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
}) {}

class DeliveryFailed extends Schema.TaggedError<DeliveryFailed>()("DeliveryFailed", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

/** The part of a monitor that can name a domain. An imported database can hold anything in it. */
export interface DomainTarget {
    readonly type?: unknown;
    readonly url?: unknown;
    readonly hostname?: unknown;
    readonly grpcUrl?: unknown;
}

interface WatchedMonitor extends DomainTarget {
    readonly id: number;
    readonly name: string | null;
}

/** The parts that code which is not rewritten yet provides. */
interface LegacyAlerts {
    /** Fails if the service refuses the message or the settings cannot be used. */
    readonly deliver: (settings: unknown, text: string) => Promise<void>;
}

/** As this server stores a date, or the milliseconds that another program stored. */
type StoredDate = string | number;

interface DomainAlert {
    readonly domain: string;
    readonly expiry: StoredDate;
    readonly monitorID: number;
    readonly days: number;
    readonly text: string;
    /** Whether the check that found it due was given up. */
    readonly isStopped: () => boolean;
}

const defaultLimits = [7, 14, 21];
/** RDAP servers correct a date by up to a time zone, while a renewal normally adds a year. */
const LARGEST_CORRECTION_DAYS = 1;
const RETRY_ALERT_MS = 60 * 60 * 1000;

const isSupportedType = (type: unknown): type is keyof typeof TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD =>
    typeof type === "string" && type in TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD;

/** Any later date is a renewal. */
const latestCorrection = (expiry: StoredDate) => dayjs.utc(expiry).add(LARGEST_CORRECTION_DAYS, "day");

/** As the database stores a date. */
const storedDate = (date: number | dayjs.Dayjs) => dayjs.utc(date).format("YYYY-MM-DD HH:mm:ss.SSS");

const daysBetween = (now: number, expiry: StoredDate) => dayjs.utc(expiry).diff(dayjs.utc(now), "day");

/** The stored date, if it is one. Earlier versions stored the text "Invalid Date" after a failed lookup. */
const readableDate = (stored: unknown): StoredDate | null =>
    (typeof stored === "string" || typeof stored === "number") && stored && dayjs.utc(stored).isValid() ? stored : null;

/**
 * After a renewal, every alert is due again. Without a stored date, a renewal cannot be ruled out. An alert for clearly
 * fewer days than remain is from before a renewal as well.
 */
function outdatedAlerts(now: number, expiry: number, storedExpiry: StoredDate | null) {
    const isRenewed = storedExpiry === null || dayjs.utc(expiry).isAfter(latestCorrection(storedExpiry));
    return isRenewed ? "all" : daysBetween(now, expiry) - LARGEST_CORRECTION_DAYS;
}

interface StartedAlerts {
    /** Waits until they are sent. */
    readonly sent: Effect.Effect<void>;
}

const noAlerts: StartedAlerts = { sent: Effect.void };

/** Knows when the domains of the monitors expire, and tells their owners before that. */
export class DomainExpiry extends Context.Service<
    DomainExpiry,
    {
        /** The domain that a monitor would watch. `domain` is null for a public suffix, such as "co.uk". */
        support(
            target: DomainTarget
        ): Effect.Effect<{ readonly domain: string | null; readonly tld: string | undefined }, DomainUnsupported>;
        /** The date that is known for the domain of a monitor. It looks nothing up. */
        find(
            target: DomainTarget
        ): Effect.Effect<
            { readonly expiry: Date; readonly daysRemaining: number } | null,
            DomainUnsupported | SqliteError
        >;
        /**
         * Looks the domain of a monitor up at most once a day, and starts the alerts that are due, without waiting for
         * them. A failure must not fail the check, so it is only logged. Once `isStopped` is true, no alert starts.
         */
        observe(monitor: WatchedMonitor, isStopped?: () => boolean): Effect.Effect<StartedAlerts>;
    }
>()("iglo.monitor/services/DomainExpiry") {
    static readonly layerFromLegacy = ({ deliver }: LegacyAlerts) =>
        Layer.effect(
            DomainExpiry,
            Effect.gen(function* () {
                const sqlite = yield* Sqlite;
                const rdap = yield* Rdap;
                const settings = yield* SettingsStore;
                const domains = yield* DomainRepository;
                const links = yield* NotificationLinkRepository;
                const scope = yield* Effect.scope;
                const lookups = new Map<string, Fiber.Fiber<StoredDate | null, SqliteError>>();
                /** When each alert may be tried again. */
                const nextAttempts = new Map<string, number>();

                const inspect = Effect.fnUntraced(function* ({ type, ...fields }: DomainTarget) {
                    if (!isSupportedType(type)) {
                        return yield* new DomainUnsupported({
                            message: "domain_expiry_unsupported_monitor_type",
                            meta: {},
                        });
                    }
                    const target = fields[TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD[type]];
                    if (typeof target !== "string" || target.length === 0) {
                        return yield* new DomainUnsupported({
                            message: "domain_expiry_unsupported_missing_target",
                            meta: {},
                        });
                    }

                    const { parse } = yield* Effect.promise(() => import("tldts"));
                    const { domain, hostname, isIcann, publicSuffix } = parse(target);
                    if (!isIcann) {
                        return yield* new DomainUnsupported({
                            message: "domain_expiry_unsupported_is_icann",
                            meta: { domain: domain ?? hostname ?? "EMPTY DOMAIN", publicSuffix },
                        });
                    }
                    const tld = publicSuffix?.split(".").pop();
                    const server = tld ? yield* rdap.serverOf(tld) : null;
                    if (server === null) {
                        return yield* new DomainUnsupported({ message: NO_RDAP_SERVER, meta: { publicSuffix } });
                    }
                    // One name for both spellings of an international domain. tldts handles case and a trailing dot.
                    return { domain: domain && (domainToASCII(domain) || domain), tld, server };
                });

                const findExpiry = Effect.fnUntraced(function* (domain: string) {
                    const row = yield* domains.find(domain);
                    const expiry = readableDate(row?.expiry);
                    const now = yield* Clock.currentTimeMillis;
                    return expiry === null ? null : { expiry, daysRemaining: daysBetween(now, expiry) };
                });

                const refresh = Effect.fnUntraced(function* (server: string, domain: string) {
                    const row = yield* domains.find(domain);
                    const storedExpiry = readableDate(row?.expiry);
                    const isReadable = !row?.expiry || storedExpiry !== null;
                    const lastCheck = readableDate(row?.last_check);
                    const start = yield* Clock.currentTimeMillis;
                    if (isReadable && lastCheck !== null && dayjs.utc(start).diff(dayjs.utc(lastCheck), "day") < 1) {
                        yield* Effect.logDebug(`Domain expiry already checked recently for ${domain}, won't re-check.`);
                        return storedExpiry;
                    }

                    const found = yield* rdap.expiryOf(server, domain);
                    const now = yield* Clock.currentTimeMillis;
                    const expiry = found === null ? storedExpiry : storedDate(found);
                    const forget = found === null ? null : outdatedAlerts(now, found, storedExpiry);
                    yield* domains.saveLookup({ domain, expiry, checkedAt: storedDate(now) }, forget);
                    return expiry;
                });

                /** Monitors of the same domain share one row, so they share a running lookup as well. */
                const lookUp = (server: string, domain: string) =>
                    Effect.suspend(() => {
                        const running = lookups.get(domain);
                        if (running !== undefined) {
                            return Fiber.join(running);
                        }
                        const lookup = Effect.ensuring(
                            refresh(server, domain),
                            Effect.sync(() => lookups.delete(domain))
                        );
                        return Effect.forkIn(lookup, scope).pipe(
                            Effect.tap((fiber) => Effect.sync(() => lookups.set(domain, fiber))),
                            Effect.uninterruptible,
                            Effect.flatMap(Fiber.join)
                        );
                    });

                const deliverOnce = Effect.fnUntraced(function* (
                    { id, config }: LinkedNotification,
                    { domain, expiry, monitorID, days, text, isStopped }: DomainAlert
                ) {
                    const alert = { domain, notificationID: id, days };
                    if ((yield* domains.wasAlerted(alert)) || isStopped()) {
                        return;
                    }
                    yield* Effect.tryPromise({
                        try: async () => deliver(parseJsonSetting(String(config)), text),
                        catch: (cause) => new DeliveryFailed({ message: errorMessage(cause), cause }),
                    });
                    // The domain can be renewed during a slow delivery, and then the alert is due again. A delivery that
                    // takes over an hour can also end after the next attempt.
                    yield* domains.recordAlert(alert, monitorID, storedDate(latestCorrection(expiry)));
                });

                /** An alert that is being sent or was refused is not tried again for an hour. */
                const sendOnce = Effect.fnUntraced(function* (notification: LinkedNotification, alert: DomainAlert) {
                    const attempt = `${alert.domain}:${notification.id}`;
                    const now = yield* Clock.currentTimeMillis;
                    if (now < (nextAttempts.get(attempt) ?? 0)) {
                        return;
                    }
                    const nextAttempt = now + RETRY_ALERT_MS;
                    nextAttempts.set(attempt, nextAttempt);
                    yield* deliverOnce(notification, alert).pipe(
                        Effect.andThen(
                            Effect.sync(() => {
                                if (nextAttempts.get(attempt) === nextAttempt) {
                                    nextAttempts.delete(attempt);
                                }
                            })
                        ),
                        Effect.catch((error) =>
                            Effect.logError(
                                `Cannot send domain notification to ${String(notification.name)}:`,
                                error._tag === "DeliveryFailed" ? error.cause : error
                            )
                        )
                    );
                });

                const readLimits = Effect.gen(function* () {
                    const stored = yield* settings.read("domainExpiryNotifyDays");
                    if (Array.isArray(stored)) {
                        return stored.map(Number);
                    }
                    yield* settings.set("domainExpiryNotifyDays", defaultLimits, "general");
                    return defaultLimits;
                });

                /**
                 * Sends the alert of the closest threshold that the domain has reached, once to each notification.
                 * Monitors of the same domain can share a notification, so it is recorded per notification.
                 */
                const sendAlerts = Effect.fnUntraced(function* (
                    domain: string,
                    notifications: ReadonlyArray<LinkedNotification>,
                    monitorID: number,
                    isStopped: () => boolean
                ) {
                    if (notifications.length === 0) {
                        yield* Effect.logDebug("No notification, no need to send domain notification");
                        return;
                    }
                    const found = yield* findExpiry(domain);
                    // Day.js moves a date that does not exist, such as month 13, to one that does. No alert may use that.
                    if (found === null || Number.isNaN(new Date(found.expiry).getTime())) {
                        yield* Effect.logWarning(`No valid expiry date is stored for ${domain}, skipping notification`);
                        return;
                    }
                    const { daysRemaining, expiry } = found;
                    yield* Effect.logDebug(`${domain} expires in ${daysRemaining} days`);

                    const reached = (yield* readLimits).filter((days) => daysRemaining <= days);
                    if (reached.length === 0) {
                        yield* Effect.logDebug(`No need to send domain notification for ${domain}`);
                        return;
                    }
                    const alert = {
                        domain,
                        expiry,
                        monitorID,
                        isStopped,
                        days: Math.min(...reached),
                        text: `Domain name ${domainToUnicode(domain) || domain} will expire in ${daysRemaining} days`,
                    };
                    yield* Effect.forEach(notifications, (notification) => sendOnce(notification, alert), {
                        // As many as the user has set up. One that hangs must not delay the others.
                        concurrency: "unbounded",
                        discard: true,
                    });
                });

                const watch = Effect.fnUntraced(function* (monitor: WatchedMonitor, isStopped: () => boolean) {
                    const { domain, server } = yield* inspect(monitor);
                    const expiry = domain && (yield* lookUp(server, domain));
                    if (!domain || !expiry || !(yield* areGroupsActive(sqlite, monitor.id))) {
                        yield* Effect.logDebug(`Failed getting expiration date for domain ${domain}`);
                        return noAlerts;
                    }
                    const notifications = yield* links.list(monitor.id);
                    const alerts = yield* sendAlerts(domain, notifications, monitor.id, isStopped).pipe(
                        Effect.catchCause((cause) =>
                            Effect.logError(`Cannot send the domain alerts of ${monitor.name}:`, Cause.squash(cause))
                        ),
                        // The end of the server waits for them, so that no alert is sent but not recorded.
                        Effect.forkIn(scope, { startImmediately: true, uninterruptible: true })
                    );
                    return { sent: Fiber.join(alerts) };
                });

                return DomainExpiry.of({
                    support: Effect.fnUntraced(function* (target: DomainTarget) {
                        const { domain, tld } = yield* inspect(target);
                        return { domain, tld };
                    }),
                    find: Effect.fnUntraced(function* (target: DomainTarget) {
                        const { domain } = yield* inspect(target);
                        const found = domain ? yield* findExpiry(domain) : null;
                        return (
                            found && { expiry: dayjs.utc(found.expiry).toDate(), daysRemaining: found.daysRemaining }
                        );
                    }),
                    observe: (monitor, isStopped = () => false) =>
                        watch(monitor, isStopped).pipe(
                            Effect.catchTags({
                                DomainUnsupported: ({ message, meta }) =>
                                    Effect.as(
                                        message === NO_RDAP_SERVER
                                            ? Effect.logWarning(
                                                  `Domain expiry unsupported for '.${meta.publicSuffix}' because its RDAP endpoint is not listed in the IANA database.`
                                              )
                                            : Effect.void,
                                        noAlerts
                                    ),
                                SqliteError: ({ message }) =>
                                    Effect.as(
                                        Effect.logDebug(`Cannot check the domain of ${monitor.name}: ${message}`),
                                        noAlerts
                                    ),
                            }),
                            Effect.annotateLogs(logModule("domain_expiry"))
                        ),
                });
            })
        );
}
