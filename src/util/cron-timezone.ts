/**
 * The name of a timezone for `Bun.cron`, which accepts no offsets such as `+02:00`. The signs of the names for fixed
 * offsets are the other way round: `Etc/GMT-2` is `+02:00`.
 * @returns Null for an offset that has no name, such as `+05:30`
 */
export function cronTimezone(timezone: string) {
    const offset = /^([+-])(\d\d)(?::?(\d\d))?$/.exec(timezone);
    if (offset === null) {
        return timezone;
    }
    const [, sign, digits, minutes = "00"] = offset;
    const hours = Number(digits);
    if (minutes !== "00" || hours > (sign === "+" ? 14 : 12)) {
        return null;
    }
    return `Etc/GMT${sign === "+" ? "-" : "+"}${hours}`;
}
