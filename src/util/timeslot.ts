import dayjs from "dayjs";
import { SQL_DATETIME_FORMAT_WITHOUT_SECOND } from "@/constants";

type Timeslot = { startDate: string; endDate: string };

/** A single window has the wall time of the maintenance. The windows of all other strategies are instants. */
const inZone = (date: string, timezone: string) =>
    date.endsWith("Z") ? dayjs(date).tz(timezone) : dayjs.tz(date, timezone);

/** The times of a slot in the timezone of its maintenance, with the offset at those times. */
export function describeTimeslot({ startDate, endDate }: Timeslot, timezone: string) {
    const start = inZone(startDate, timezone);
    const end = inZone(endDate, timezone);
    const offsets = new Set([start.format("Z"), end.format("Z")]);
    return {
        start: start.format(SQL_DATETIME_FORMAT_WITHOUT_SECOND),
        end: end.format(SQL_DATETIME_FORMAT_WITHOUT_SECOND),
        // Two offsets if the clock changes during the window.
        offset: [...offsets].map((offset) => `UTC${offset}`).join(" / "),
    };
}
