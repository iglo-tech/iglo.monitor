import { ref, computed } from "vue";
import dayjs from "dayjs";
import type { ConfigType } from "dayjs";

const userTimezone = ref(localStorage.getItem("timezone") || "auto");

const timezone = computed(() => {
    if (userTimezone.value === "auto") {
        return dayjs.tz.guess();
    }
    return userTimezone.value;
});

/** Return a value in a custom format */
function datetimeFormat(value: ConfigType, format: string) {
    if (value !== undefined && value !== "") {
        return dayjs.utc(value).tz(timezone.value).format(format);
    }
    return "";
}

/** Convert value to UTC */
function toUTC(value: ConfigType) {
    return dayjs.tz(value, timezone.value).utc().format();
}

/** Used for <input type="datetime" /> */
function toDateTimeInputFormat(value: ConfigType) {
    return datetimeFormat(value, "YYYY-MM-DDTHH:mm");
}

/** Return a given value in the format YYYY-MM-DD HH:mm:ss */
function datetime(value: ConfigType) {
    return datetimeFormat(value, "YYYY-MM-DD HH:mm:ss");
}

/** Converts a Unix timestamp to a formatted date and time string. */
function unixToDateTime(value: number) {
    return dayjs.unix(value).tz(timezone.value).format("YYYY-MM-DD HH:mm:ss");
}

/** Converts a Unix timestamp to a dayjs object. */
function unixToDayjs(value: number) {
    return dayjs.unix(value).tz(timezone.value);
}

/** Converts the given value to a dayjs object. */
function toDayjs(value: ConfigType) {
    return dayjs.utc(value).tz(timezone.value);
}

/** Get time for maintenance */
function datetimeMaintenance(value: string | number | Date) {
    const inputDate = new Date(value);
    const now = new Date(Date.now());

    if (
        inputDate.getFullYear() === now.getUTCFullYear() &&
        inputDate.getMonth() === now.getUTCMonth() &&
        inputDate.getDay() === now.getUTCDay()
    ) {
        return datetimeFormat(value, "HH:mm");
    }
    return datetimeFormat(value, "YYYY-MM-DD HH:mm");
}

/** Return a given value in the format YYYY-MM-DD */
function date(value: ConfigType) {
    return datetimeFormat(value, "YYYY-MM-DD");
}

/** Return a given value in the format HH:mm or HH:mm:ss */
function time(value: ConfigType, second = true) {
    const secondString = second ? ":ss" : "";
    return datetimeFormat(value, "HH:mm" + secondString);
}

/** Datetime formatting helpers shared across the app. */
export function useDatetime() {
    return {
        userTimezone,
        timezone,
        toUTC,
        toDateTimeInputFormat,
        datetime,
        unixToDateTime,
        unixToDayjs,
        toDayjs,
        datetimeMaintenance,
        date,
        time,
        datetimeFormat,
    };
}
