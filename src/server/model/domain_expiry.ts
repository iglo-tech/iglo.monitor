// @ts-nocheck

import { SQLiteModel } from "@/server/sqlite-model";
import { log } from "@/server/logger";
import { TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD } from "@/constants";
import rdapDnsDataFallback from "@/server/assets/rdap-dns.json" with { type: "json" };
import { sendNotification } from "@/server/notification-provider-registry";
import TranslatableError from "@/server/translatable-error";
import dayjs from "dayjs";
import { domainToASCII, domainToUnicode } from "node:url";

/**
 * Find the RDAP server for a given TLD
 * @param {string} tld TLD
 * @returns {string|null} First RDAP server found
 */
async function getRdapServer(tld, settings) {
    const rdapDnsData = await getRdapDnsData(settings);
    const services = rdapDnsData["services"] ?? [];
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
async function getRdapDnsData(settings) {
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

        const data = await response.json();

        // Simple validation
        if (!data.services || !Array.isArray(data.services)) {
            throw new Error("Invalid RDAP DNS data structure");
        }

        state.data = data;

        // Next week
        state.nextChecking = Date.now() + 7 * 24 * 60 * 60 * 1000;
        await settings.set("rdapDnsData", data);
        log.info("rdap", "RDAP DNS data updated successfully. Number of services: " + data.services.length);
    } catch (error) {
        log.info("rdap", `Uable to update RDAP DNS data from source: ${error.message}`);
        state.data = await getOfflineRdapDnsData(settings);

        // Check again next day
        state.nextChecking = Date.now() + 24 * 60 * 60 * 1000;
    }

    state.running = false;
    return state.data;
}

/**
 * Get RDAP DNS data from Setting or hardcoded file as fallback
 * Fail safe
 * @returns {Promise<{}>} RDAP DNS data
 */
async function getOfflineRdapDnsData(settings) {
    let data = null;
    try {
        data = await settings.get("rdapDnsData");

        // Simple validation
        if (!data.services || !Array.isArray(data.services)) {
            throw new Error("Invalid RDAP DNS data structure");
        }
    } catch (e) {
        // If not downloaded previously, use the hardcoded data
        data = rdapDnsDataFallback;
    }
    return data;
}

/**
 * Request RDAP server to retrieve the expiry date of a domain
 * @param {string} domain Domain to retrieve the expiry date from
 * @returns {Promise<(Date|null)>} Expiry date from RDAP server
 */
async function getRdapDomainExpiryDate(domain, settings) {
    const { parse } = await import("tldts");
    const tld = parse(domain).publicSuffix;
    const rdapServer = await getRdapServer(tld, settings);
    if (rdapServer === null) {
        log.warn("rdap", `No RDAP server found, TLD ${tld} not supported.`);
        return null;
    }
    const url = `${rdapServer}domain/${domain}`;

    let rdapInfos;
    try {
        const res = await fetch(url);
        if (res.status !== 200) {
            return null;
        }
        rdapInfos = await res.json();
    } catch {
        log.warn("rdap", "Not able to get expiry date from RDAP");
        return null;
    }

    if (rdapInfos["events"] === undefined) {
        return null;
    }
    for (const event of rdapInfos["events"]) {
        if (event["eventAction"] === "expiration") {
            const expiryDate = new Date(event["eventDate"]);
            return isNaN(expiryDate.getTime()) ? null : expiryDate;
        }
    }
    return null;
}

/** RDAP servers correct a date by up to a time zone, while a renewal normally adds a year. */
const LARGEST_CORRECTION_DAYS = 1;
const RETRY_ALERT_MS = 60 * 60 * 1000;

/**
 * The `type` of a domain alert in `notification_sent_history`, a table shared with the certificate alerts.
 * Without a notification ID, it is the prefix of all alerts of the domain.
 */
const sentAlertType = (domainName, notificationID = "") => `domain:${domainName}:${notificationID}`;

class DomainExpiry extends SQLiteModel {
    /**
     * @param {string} domain Domain name
     * @returns {Promise<DomainExpiry>} Domain model
     */
    static async findByName(domain, store) {
        return store.findOne("domain_expiry", "domain = ?", [domain]);
    }

    /**
     * @param {string} domain Domain name
     * @returns {DomainExpiry} Domain model
     */
    static createByName(domain, store) {
        const d = store.createModel("domain_expiry");
        d.domain = domain;
        return d;
    }

    /**
     * @param {Monitor} monitor Monitor object
     * @throws {TranslatableError} Throws an error if the monitor type is unsupported or missing target.
     * @returns {Promise<{ domain: string, tld: string }>} Domain expiry support info
     */
    static async checkSupport(monitor, settings) {
        if (!(monitor.type in TYPES_WITH_DOMAIN_EXPIRY_SUPPORT_VIA_FIELD)) {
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
        const rootTld = publicSuffix.split(".").pop();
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

    /**
     * @param {string} domainName Domain name
     * @returns {Promise<DomainExpiry>} Domain expiry model
     */
    static async findByDomainNameOrCreate(domainName, store) {
        let domain = await DomainExpiry.findByName(domainName, store);
        if (!domain && domainName) {
            domain = await DomainExpiry.createByName(domainName, store);
        }
        return domain;
    }

    /**
     * @returns {number} number of days remaining before expiry
     */
    get daysRemaining() {
        return dayjs.utc(this.expiry).diff(dayjs.utc(), "day");
    }

    /**
     * @returns {Promise<(Date|null)>} Expiry date from RDAP
     */
    async getExpiryDate(settings) {
        return getRdapDomainExpiryDate(this.domain, settings);
    }

    /**
     * Looks the domain up at most once a day. A failed lookup counts too, and keeps the stored date.
     * @param {string} domainName Domain name
     * @returns {Promise<string|null>} Stored expiry date, null if it is unknown
     */
    static async checkExpiry(domainName, store, settings) {
        // Monitors of the same domain share one row, so they share a running lookup as well.
        const lookups = (settings.domainExpiryLookups ||= new Map());
        if (!lookups.has(domainName)) {
            const lookup = DomainExpiry.#refreshExpiry(domainName, store, settings);
            lookups.set(
                domainName,
                lookup.finally(() => lookups.delete(domainName))
            );
        }
        return lookups.get(domainName);
    }

    static async #refreshExpiry(domainName, store, settings) {
        if (!domainName) {
            return null;
        }
        const row = await DomainExpiry.findByName(domainName, store);
        const storedExpiry = row?.expiry && dayjs.utc(row.expiry).isValid() ? row.expiry : null;
        // Earlier versions stored the text "Invalid Date" after a failed lookup.
        const isReadable = !row?.expiry || storedExpiry !== null;
        if (isReadable && row?.last_check && dayjs.utc().diff(dayjs.utc(row.last_check), "day") < 1) {
            log.debug("domain_expiry", `Domain expiry already checked recently for ${domainName}, won't re-check.`);
            return storedExpiry;
        }

        const expiryDate = await getRdapDomainExpiryDate(domainName, settings);
        if (expiryDate !== null) {
            await DomainExpiry.#forgetOutdatedAlerts(domainName, expiryDate, storedExpiry, store);
        }
        const expiry = expiryDate === null ? storedExpiry : store.isoDateTimeMillis(expiryDate);
        await store.exec(
            `INSERT INTO domain_expiry (domain, expiry, last_check) VALUES (?, ?, ?)
            ON CONFLICT (domain) DO UPDATE SET
                expiry = excluded.expiry,
                last_check = excluded.last_check`,
            [domainName, expiry, store.isoDateTimeMillis()]
        );
        return expiry;
    }

    /**
     * After a renewal, every alert is due again. Without a stored date, a renewal cannot be ruled out.
     * An alert for clearly fewer days than remain is from before a renewal as well.
     */
    static async #forgetOutdatedAlerts(domainName, expiryDate, storedExpiry, store) {
        const isRenewed =
            storedExpiry === null ||
            dayjs.utc(expiryDate).isAfter(dayjs.utc(storedExpiry).add(LARGEST_CORRECTION_DAYS, "day"));
        const daysRemaining = dayjs.utc(expiryDate).diff(dayjs.utc(), "day");
        const type = sentAlertType(domainName);
        await store.exec("DELETE FROM notification_sent_history WHERE substr(type, 1, ?) = ? AND (? OR days < ?)", [
            type.length,
            type,
            isRenewed ? 1 : 0,
            daysRemaining - LARGEST_CORRECTION_DAYS,
        ]);
    }

    /**
     * Sends the alert of the closest threshold that the domain has reached, once to each notification.
     * Monitors of the same domain can share a notification, so it is recorded per notification.
     * @param {NotificationProviderRegistry} providerRegistry Runtime-owned provider registry
     * @param {string} domainName the domain name to send notifications for
     * @param {LooseObject<any>[]} notificationList notification List
     * @param {number} monitorID The monitor that sends the alert
     * @returns {Promise<void>}
     */
    static async sendNotifications(providerRegistry, settings, store, domainName, notificationList, monitorID) {
        if (notificationList.length === 0) {
            log.debug("domain_expiry", "No notification, no need to send domain notification");
            return;
        }
        const domain = await DomainExpiry.findByDomainNameOrCreate(domainName, store);
        // sanity check if expiry date is valid before calculating days remaining. Should not happen and likely indicates a bug in the code.
        if (!domain.expiry || isNaN(new Date(domain.expiry).getTime())) {
            log.warn(
                "domain_expiry",
                `No valid expiry date passed to sendNotifications for ${domainName} (expiry: ${domain.expiry}), skipping notification`
            );
            return;
        }

        const daysRemaining = domain.daysRemaining;
        log.debug("domain_expiry", `${domainName} expires in ${daysRemaining} days`);

        let notifyDays = await settings.get("domainExpiryNotifyDays");
        if (notifyDays == null || !Array.isArray(notifyDays)) {
            // Reset Default
            await settings.set("domainExpiryNotifyDays", [7, 14, 21], "general");
            notifyDays = [7, 14, 21];
        }
        const reachedDays = notifyDays.filter((days) => daysRemaining <= days);
        if (reachedDays.length === 0) {
            log.debug("domain_expiry", `No need to send domain notification for ${domainName}`);
            return;
        }
        const targetDays = Math.min(...reachedDays);

        await Promise.all(
            notificationList.map((notification) =>
                DomainExpiry.#sendOnce(providerRegistry, settings, store, notification, {
                    type: sentAlertType(domainName, notification.id),
                    monitorID,
                    targetDays,
                    message: `Domain name ${domainToUnicode(domainName) || domainName} will expire in ${daysRemaining} days`,
                })
            )
        );
    }

    /** An alert that is being sent or was refused is not tried again for an hour. */
    static async #sendOnce(providerRegistry, settings, store, notification, { type, monitorID, targetDays, message }) {
        const nextAttempts = (settings.domainExpiryNextAttempts ||= new Map());
        if (Date.now() < (nextAttempts.get(type) ?? 0)) {
            return;
        }
        nextAttempts.set(type, Date.now() + RETRY_ALERT_MS);
        try {
            const sent = await store.getRow("SELECT id FROM notification_sent_history WHERE type = ? AND days <= ?", [
                type,
                targetDays,
            ]);
            if (!sent) {
                await sendNotification(providerRegistry, JSON.parse(notification.config), message);
                // An attempt that took over an hour can end after the next one.
                await store.exec(
                    "INSERT INTO notification_sent_history (type, monitor_id, days) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
                    [type, monitorID, targetDays]
                );
            }
            nextAttempts.delete(type);
        } catch (e) {
            log.error("domain_expiry", `Cannot send domain notification to ${notification.name}:`, e);
        }
    }
}

export default DomainExpiry;
