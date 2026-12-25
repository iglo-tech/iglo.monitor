import * as DateTime from "effect/DateTime";

/** `YYYY-MM-DD HH:mm:ss.SSS` in UTC, as the database stores a time. */
export const storedTime = (time: DateTime.Utc) => DateTime.formatIso(time).slice(0, -1).replace("T", " ");

/** The milliseconds of a stored time, which is in UTC also without saying so. */
export const parseTime = (stored: unknown) => {
    const text = String(stored);
    return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(" ", "T")}Z`);
};
