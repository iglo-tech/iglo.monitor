import type { RepositoryRuntime } from "@/server/app-runtime";
import { log } from "@/server/logger";
import { TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD } from "@/constants";
import rdapDnsDataFallback from "@/server/assets/rdap-dns.json" with { type: "json" };
import { parseJsonSetting } from "@/server/json-setting";
import { errorMessage } from "@/server/services/error-message";
import { sendNotification } from "@/server/notification-provider-registry";
import TranslatableError from "@/server/translatable-error";
import type { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import { DomainRepository } from "@/server/repositories/domains";
import type { LinkedNotification } from "@/server/repositories/notification-links";
import dayjs from "dayjs";
import { domainToASCII, domainToUnicode } from "node:url";
import type { StoredValue } from "@/server/services/settings-store";

interface RdapDnsData {
    services: Array<Array<Array<string>>>;
}

interface DomainSettings {
    get(key: string): Promise<StoredValue>;
    set(key: string, value: unknown, type?: string): Promise<void>;
    rdapDnsCache?: { data: RdapDnsData | null; nextChecking: number; running: boolean };
}

type DomainNotification = Pick<LinkedNotification, "id" | "name" | "config">;

/** As this server stores a date, or the milliseconds that another program stored. */
type StoredDate = string | number;

interface DomainAlert {
    domain: string;
    expiry: StoredDate;
    monitorID: number;
    targetDays: number;
    message: string;
}

/** The parts of the server that the domain checks use. */
interface DomainExpiryServer {
    runtime: RepositoryRuntime;
    settings: DomainSettings;
    notificationProviderRegistry: Pick<NotificationProviderRegistry, "get" | "proxy">;
    domainExpiryRuns: {
        lookups: Map<string, Promise<StoredDate | null>>;
        /** When each alert may be tried again. */
        nextAttempts: Map<string, number>;
    };
}

function isRdapDnsData(data: unknown): data is RdapDnsData {
    return typeof data === "object" && data !== null && "services" in data && Array.isArray(data.services);
}

/**
 * Find the RDAP server for a given TLD
 * @param {string} tld TLD
 * @returns {string|null} First RDAP server found
 */
async function getRdapServer(tld: string | null, settings: DomainSettings) {
    const rdapDnsData = await getRdapDnsData(settings);
    const services = rdapDnsData.services;
    const rootTld = tld?.split(".").pop();
    if (rootTld) {
        for (const [tlds, urls] of services) {
            if (tlds.includes(rootTld)) {
                return urls[0];
            }
        }
    }
    log.debug("rdap", `No RDAP server found for TLD ${tld}`);
    return null;
}

/**
 * Get RDAP DNS data from IANA and save to Setting
 * @returns {Promise<{}>} RDAP DNS data
 */
async function getRdapDnsData(settings: DomainSettings): Promise<RdapDnsData> {
    const state = (settings.rdapDnsCache ||= { data: null, nextChecking: 0, running: false });
    // Cache for one week
    if (state.data && Date.now() < state.nextChecking) {
        return state.data;
    }

    // Avoid multiple simultaneous updates
    // Use older data first if another update is in progress
    if (state.running) {
        return await getOfflineRdapDnsData(settings);
    }

    try {
        state.running = true;
        log.info("rdap", "Updating RDAP DNS data from IANA...");
        const response = await fetch("https://data.iana.org/rdap/dns.json");
        if (!response.ok) {
            throw new Error(`HTTP error: ${response.status}`);
        }

        const data: unknown = await response.json();
        if (!isRdapDnsData(data)) {
            throw new Error("Invalid RDAP DNS data structure");
        }

        state.data = data;

        // Next week
        state.nextChecking = Date.now() + 7 * 24 * 60 * 60 * 1000;
        await settings.set("rdapDnsData", data);
        log.info("rdap", "RDAP DNS data updated successfully. Number of services: " + data.services.length);
    } catch (error) {
        log.info("rdap", `Uable to update RDAP DNS data from source: ${errorMessage(error)}`);
        state.data = await getOfflineRdapDnsData(settings);

        // Check again next day
        state.nextChecking = Date.now() + 24 * 60 * 60 * 1000;
    }

    state.running = false;
    return state.data ?? rdapDnsDataFallback;
}

/**
 * Get RDAP DNS data from Setting or hardcoded file as fallback
 * Fail safe
 * @returns {Promise<{}>} RDAP DNS data
 */
async function getOfflineRdapDnsData(settings: DomainSettings): Promise<RdapDnsData> {
    const data: unknown = await settings.get("rdapDnsData").catch(() => null);
    // If not downloaded previously, use the hardcoded data
    return isRdapDnsData(data) ? data : rdapDnsDataFallback;
}

/**
 * Request RDAP server to retrieve the expiry date of a domain
 * @param {string} domain Domain to retrieve the expiry date from
 * @returns {Promise<(Date|null)>} Expiry date from RDAP server
 */
async function getRdapDomainExpiryDate(domain: string, settings: DomainSettings) {
    const { parse } = await import("tldts");
    const tld = parse(domain).publicSuffix;
    const rdapServer = await getRdapServer(tld, settings);
    if (rdapServer === null) {
        log.warn("rdap", `No RDAP server found, TLD ${tld} not supported.`);
        return null;
    }
    const url = `${rdapServer}domain/${domain}`;

    let answer: unknown;
    try {
        const res = await fetch(url);
        if (res.status !== 200) {
            return null;
        }
        answer = await res.json();
    } catch {
        log.warn("rdap", "Not able to get expiry date from RDAP");
        return null;
    }

    const expiryDate = new Date(expirationDate(answer) ?? "");
    return Number.isNaN(expiryDate.getTime()) ? null : expiryDate;
}

/** The date of the `expiration` event in an RDAP answer. */
function expirationDate(answer: unknown) {
    if (typeof answer !== "object" || answer === null || !("events" in answer) || !Array.isArray(answer.events)) {
        return null;
    }
    const events: Array<unknown> = answer.events;
    for (const event of events) {
        const isExpiration =
            typeof event === "object" && event !== null && "eventAction" in event && event.eventAction === "expiration";
        if (isExpiration && "eventDate" in event && typeof event.eventDate === "string") {
            return event.eventDate;
        }
    }
    return null;
}

const isMonitorType = (type: string): type is keyof typeof TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD =>
    type in TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD;

/** RDAP servers correct a date by up to a time zone, while a renewal normally adds a year. */
const LARGEST_CORRECTION_DAYS = 1;
/** Any later date is a renewal. */
const latestCorrection = (expiry: StoredDate) => dayjs.utc(expiry).add(LARGEST_CORRECTION_DAYS, "day");
const RETRY_ALERT_MS = 60 * 60 * 1000;

/** As the database stores a date. */
const storedDate = (date: dayjs.ConfigType) => dayjs(date).utc().format("YYYY-MM-DD HH:mm:ss.SSS");

const daysUntil = (expiry: dayjs.ConfigType) => dayjs.utc(expiry).diff(dayjs.utc(), "day");

/** The stored date, if it is one. Earlier versions stored the text "Invalid Date" after a failed lookup. */
const readableDate = (stored: unknown): StoredDate | null =>
    (typeof stored === "string" || typeof stored === "number") && stored && dayjs.utc(stored).isValid() ? stored : null;

class DomainExpiry {
    /**
     * @param {Monitor} monitor Monitor object
     * @throws {TranslatableError} Throws an error if the monitor type is unsupported or missing target.
     * @returns {Promise<{ domain: string, tld: string }>} Domain expiry support info
     */
    static async checkSupport(
        monitor: { type: string; url?: unknown; hostname?: unknown; grpcUrl?: unknown },
        settings: DomainSettings
    ) {
        if (!isMonitorType(monitor.type)) {
            throw new TranslatableError("domain_expiry_unsupported_monitor_type");
        }
        const targetField = TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD[monitor.type];
        const target = monitor[targetField];
        if (typeof target !== "string" || target.length === 0) {
            throw new TranslatableError("domain_expiry_unsupported_missing_target");
        }

        const { parse } = await import("tldts");
        const tld = parse(target);

        // It must be checked first, filter out non-ICANN domains.
        if (!tld.isIcann) {
            throw new TranslatableError("domain_expiry_unsupported_is_icann", {
                // If domain is null, use hostname as fallback for better error message.
                domain: tld.domain ?? tld.hostname ?? "EMPTY DOMAIN",
                publicSuffix: tld.publicSuffix,
            });
        }

        const publicSuffix = tld.publicSuffix;
        const rootTld = publicSuffix?.split(".").pop();
        const rdap = await getRdapServer(publicSuffix, settings);
        if (!rdap) {
            throw new TranslatableError("domain_expiry_unsupported_unsupported_tld_no_rdap_endpoint", {
                publicSuffix,
            });
        }

        return {
            // One name for both spellings of an international domain. tldts handles case and a trailing dot.
            domain: tld.domain && (domainToASCII(tld.domain) || tld.domain),
            tld: rootTld,
        };
    }

    /** The stored expiry date of a domain, and the days until then. Null if the date is unknown. */
    static async findExpiry(domain: string, runtime: RepositoryRuntime) {
        const row = await runtime.runPromise(DomainRepository.use((domains) => domains.find(domain)));
        const expiry = readableDate(row?.expiry);
        return expiry === null ? null : { expiry, daysRemaining: daysUntil(expiry) };
    }

    /**
     * Looks the domain up at most once a day. A failed lookup counts too, and keeps the stored date.
     * @param {string} domainName Domain name
     * @returns {Promise<string|number|null>} Stored expiry date, null if it is unknown
     */
    static async checkExpiry(domainName: string, server: DomainExpiryServer) {
        // Monitors of the same domain share one row, so they share a running lookup as well.
        const { lookups } = server.domainExpiryRuns;
        const running = lookups.get(domainName);
        if (running !== undefined) {
            return running;
        }
        const lookup = DomainExpiry.#refreshExpiry(domainName, server).finally(() => lookups.delete(domainName));
        lookups.set(domainName, lookup);
        return lookup;
    }

    static async #refreshExpiry(domainName: string, { runtime, settings }: DomainExpiryServer) {
        if (!domainName) {
            return null;
        }
        const row = await runtime.runPromise(DomainRepository.use((domains) => domains.find(domainName)));
        const storedExpiry = readableDate(row?.expiry);
        const isReadable = !row?.expiry || storedExpiry !== null;
        const lastCheck = readableDate(row?.last_check);
        if (isReadable && lastCheck !== null && dayjs.utc().diff(dayjs.utc(lastCheck), "day") < 1) {
            log.debug("domain_expiry", `Domain expiry already checked recently for ${domainName}, won't re-check.`);
            return storedExpiry;
        }

        const expiryDate = await getRdapDomainExpiryDate(domainName, settings);
        const expiry = expiryDate === null ? storedExpiry : storedDate(expiryDate);
        const forget = expiryDate === null ? null : DomainExpiry.#outdatedAlerts(expiryDate, storedExpiry);
        const lookup = { domain: domainName, expiry, checkedAt: storedDate(dayjs.utc()) };
        await runtime.runPromise(DomainRepository.use((domains) => domains.saveLookup(lookup, forget)));
        return expiry;
    }

    /**
     * After a renewal, every alert is due again. Without a stored date, a renewal cannot be ruled out.
     * An alert for clearly fewer days than remain is from before a renewal as well.
     */
    static #outdatedAlerts(expiryDate: Date, storedExpiry: StoredDate | null) {
        const isRenewed = storedExpiry === null || dayjs.utc(expiryDate).isAfter(latestCorrection(storedExpiry));
        return isRenewed ? "all" : daysUntil(expiryDate) - LARGEST_CORRECTION_DAYS;
    }

    /**
     * Sends the alert of the closest threshold that the domain has reached, once to each notification.
     * Monitors of the same domain can share a notification, so it is recorded per notification.
     * @param {string} domainName the domain name to send notifications for
     * @param {LooseObject<any>[]} notificationList notification List
     * @param {number} monitorID The monitor that sends the alert
     * @returns {Promise<void>}
     */
    static async sendNotifications(
        server: DomainExpiryServer,
        domainName: string,
        notificationList: ReadonlyArray<DomainNotification>,
        monitorID: number
    ) {
        const { settings, runtime } = server;
        if (notificationList.length === 0) {
            log.debug("domain_expiry", "No notification, no need to send domain notification");
            return;
        }
        const domain = await DomainExpiry.findExpiry(domainName, runtime);
        // Should not happen and likely indicates a bug in the code.
        // Day.js moves a date that does not exist, such as month 13, to one that does. No alert may use that.
        if (domain === null || Number.isNaN(new Date(domain.expiry).getTime())) {
            log.warn("domain_expiry", `No valid expiry date is stored for ${domainName}, skipping notification`);
            return;
        }

        const { daysRemaining, expiry } = domain;
        log.debug("domain_expiry", `${domainName} expires in ${daysRemaining} days`);

        const stored = await settings.get("domainExpiryNotifyDays");
        const notifyDays: Array<unknown> = Array.isArray(stored) ? stored : [7, 14, 21];
        if (notifyDays !== stored) {
            await settings.set("domainExpiryNotifyDays", notifyDays, "general");
        }
        const thresholds = notifyDays.map(Number);
        const reachedDays = thresholds.filter((days) => daysRemaining <= days);
        if (reachedDays.length === 0) {
            log.debug("domain_expiry", `No need to send domain notification for ${domainName}`);
            return;
        }
        const targetDays = Math.min(...reachedDays);

        await Promise.all(
            notificationList.map((notification) =>
                DomainExpiry.#sendOnce(server, notification, {
                    domain: domainName,
                    expiry,
                    monitorID,
                    targetDays,
                    message: `Domain name ${domainToUnicode(domainName) || domainName} will expire in ${daysRemaining} days`,
                })
            )
        );
    }

    /** An alert that is being sent or was refused is not tried again for an hour. */
    static async #sendOnce(
        { runtime, notificationProviderRegistry, domainExpiryRuns: { nextAttempts } }: DomainExpiryServer,
        notification: DomainNotification,
        { domain, expiry, monitorID, targetDays, message }: DomainAlert
    ) {
        const attempt = `${domain}:${notification.id}`;
        if (Date.now() < (nextAttempts.get(attempt) ?? 0)) {
            return;
        }
        const nextAttempt = Date.now() + RETRY_ALERT_MS;
        nextAttempts.set(attempt, nextAttempt);
        try {
            const alert = { domain, notificationID: notification.id, days: targetDays };
            if (!(await runtime.runPromise(DomainRepository.use((domains) => domains.wasAlerted(alert))))) {
                const stored = parseJsonSetting(String(notification.config));
                const settings = typeof stored === "object" ? { ...stored } : {};
                await sendNotification(notificationProviderRegistry, settings, message);
                // The domain can be renewed during a slow delivery, and then the alert is due again.
                // A delivery that takes over an hour can also end after the next attempt.
                const latestExpiry = storedDate(latestCorrection(expiry));
                await runtime.runPromise(
                    DomainRepository.use((domains) => domains.recordAlert(alert, monitorID, latestExpiry))
                );
            }
            if (nextAttempts.get(attempt) === nextAttempt) {
                nextAttempts.delete(attempt);
            }
        } catch (error) {
            log.error("domain_expiry", `Cannot send domain notification to ${notification.name}:`, error);
        }
    }
}

export default DomainExpiry;
