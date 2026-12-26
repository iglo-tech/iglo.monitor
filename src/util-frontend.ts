import dayjs from "dayjs";
import { localeDirection, currentLocale, i18n } from "@/i18n";
import { POSITION } from "vue-toastification";
import type { PluginOptions } from "vue-toastification";

const FALLBACK_TIME_ZONES = [
    "UTC",
    "Africa/Cairo",
    "Africa/Johannesburg",
    "America/Anchorage",
    "America/Chicago",
    "America/Denver",
    "America/Los_Angeles",
    "America/New_York",
    "America/Sao_Paulo",
    "America/Toronto",
    "Asia/Bangkok",
    "Asia/Dubai",
    "Asia/Hong_Kong",
    "Asia/Jakarta",
    "Asia/Kolkata",
    "Asia/Seoul",
    "Asia/Shanghai",
    "Asia/Singapore",
    "Asia/Tokyo",
    "Australia/Sydney",
    "Europe/Amsterdam",
    "Europe/Berlin",
    "Europe/London",
    "Europe/Moscow",
    "Europe/Paris",
    "Pacific/Auckland",
    "Pacific/Honolulu",
];

/** Returns IANA timezone identifiers supported by the current engine. */
function getSupportedTimeZones() {
    if (typeof Intl.supportedValuesOf === "function") {
        try {
            return Intl.supportedValuesOf("timeZone");
        } catch {
            // Fall through to the static list for older engines.
        }
    }

    return FALLBACK_TIME_ZONES;
}

/** Returns the offset from UTC in hours for a timezone. */
function getTimezoneOffsetHours(timeZone: string, date = new Date()) {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        timeZoneName: "shortOffset",
    }).formatToParts(date);
    const offsetPart = parts.find((part) => part.type === "timeZoneName")?.value ?? "GMT";

    if (offsetPart === "GMT" || offsetPart === "UTC") {
        return 0;
    }

    const match = offsetPart.match(/(?:GMT|UTC)([+-])(\d{1,2})(?::(\d{2}))?/);
    if (!match) {
        return 0;
    }

    const sign = match[1] === "+" ? 1 : -1;
    const hours = Number.parseInt(match[2], 10);
    const minutes = match[3] ? Number.parseInt(match[3], 10) : 0;
    return sign * (hours + minutes / 60);
}

/** Returns a list of timezones sorted by their offset from UTC. */
export function timezoneList() {
    const result: Array<{ name: string; value: string; time: number }> = [];
    const timeZones = getSupportedTimeZones();

    for (let timezone of timeZones) {
        try {
            let display = dayjs().tz(timezone).format("Z");

            result.push({
                name: `(UTC${display}) ${timezone}`,
                value: timezone,
                time: getTimezoneOffsetHours(timezone),
            });
        } catch (e) {
            // Skipping not supported timezone by dayjs
        }
    }

    result.sort((a, b) => {
        if (a.time !== b.time) {
            return a.time - b.time;
        }

        return a.value.localeCompare(b.value);
    });

    return result;
}

/** Set the locale of the HTML page */
export function setPageLocale() {
    const html = document.documentElement;
    html.setAttribute("lang", currentLocale());
    html.setAttribute("dir", localeDirection());
}

/**
 * Get the tag color options
 * Shared between components
 */
export function colorOptions() {
    const { t } = i18n.global;
    return [
        { name: t("Gray"), color: "#4B5563" },
        { name: t("Red"), color: "#DC2626" },
        { name: t("Orange"), color: "#D97706" },
        { name: t("Green"), color: "#059669" },
        { name: t("Blue"), color: "#2563EB" },
        { name: t("Indigo"), color: "#4F46E5" },
        { name: t("Purple"), color: "#7C3AED" },
        { name: t("Pink"), color: "#DB2777" },
    ];
}

/** Loads the toast timeout settings from storage. */
export function loadToastSettings(): PluginOptions {
    return {
        position: POSITION.BOTTOM_RIGHT,
        containerClassName: "toast-container mb-5",
        showCloseButtonOnHover: true,

        filterBeforeCreate: (toast, toasts) => {
            if (toast.timeout === 0) {
                return false;
            } else {
                return toast;
            }
        },
    };
}

/** Get timeout for success toasts */
export function getToastSuccessTimeout() {
    let successTimeout: number | false = 20000;

    if (localStorage.toastSuccessTimeout !== undefined) {
        const parsedTimeout = parseInt(localStorage.toastSuccessTimeout);
        if (parsedTimeout != null && !Number.isNaN(parsedTimeout)) {
            successTimeout = parsedTimeout;
        }
    }

    if (successTimeout === -1) {
        successTimeout = false;
    }

    return successTimeout;
}

/** Get timeout for error toasts */
export function getToastErrorTimeout() {
    let errorTimeout: number | false = -1;

    if (localStorage.toastErrorTimeout !== undefined) {
        const parsedTimeout = parseInt(localStorage.toastErrorTimeout);
        if (parsedTimeout != null && !Number.isNaN(parsedTimeout)) {
            errorTimeout = parsedTimeout;
        }
    }

    if (errorTimeout === -1) {
        errorTimeout = false;
    }

    return errorTimeout;
}

const durationFormatOptions: Intl.DurationFormatOptions = { style: "long" };
const relativeTimeFormatOptions: Intl.RelativeTimeFormatOptions = { numeric: "always" };

/** Older browsers have no `DurationFormat`. */
const createDurationFormatter = (locale: string) =>
    Intl.DurationFormat === undefined
        ? { relative: new Intl.RelativeTimeFormat(locale, relativeTimeFormatOptions) }
        : { duration: new Intl.DurationFormat(locale, durationFormatOptions) };

let durationFormatter = createDurationFormatter(currentLocale());

/** Update locale used for duration formatting. */
export function setDurationFormatLocale(locale: string) {
    durationFormatter = createDurationFormatter(locale);
}

/** Convert seconds into a human-readable duration string. */
export function formatDuration(seconds: number): string {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor(((seconds % 86400) % 3600) / 60);
    const secs = ((seconds % 86400) % 3600) % 60;

    if (durationFormatter.duration !== undefined) {
        return durationFormatter.duration.format({
            days,
            hours,
            minutes,
            seconds: secs,
        });
    }

    const { relative } = durationFormatter;
    const parts: Array<string> = [];
    const toFormattedPart = (value: number, unitOfTime: Intl.RelativeTimeFormatUnit) => {
        const partsArray = relative.formatToParts(value, unitOfTime);
        const filteredParts = partsArray
            .filter((part, index) => part.type === "integer" || (part.type === "literal" && index > 0))
            .map((part) => part.value);

        parts.push(filteredParts.join("").trim());
    };

    if (days > 0) {
        toFormattedPart(days, "day");
    }
    if (hours > 0) {
        toFormattedPart(hours, "hour");
    }
    if (minutes > 0) {
        toFormattedPart(minutes, "minute");
    }
    if (secs > 0) {
        toFormattedPart(secs, "second");
    }

    if (parts.length > 0) {
        return parts.join(" ");
    }
    return relative.format(0, "second");
}
