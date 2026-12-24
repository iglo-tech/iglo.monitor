import dayjs from "dayjs";
import { SQL_DATETIME_FORMAT_WITHOUT_SECOND } from "@/constants";

type Timeslot = { startDate: string; endDate: string };

/**
 * The times of a slot in the timezone of its maintenance, with the offset at those times. A single window has the wall
 * time of the maintenance, also when it was stored with a "Z". The windows of all other strategies are instants.
 */
export function describeTimeslot({ startDate, endDate }: Timeslot, timezone: string, strategy: string) {
    const inZone = (date: string) => (strategy === "single" ? dayjs.tz(date, timezone) : dayjs(date).tz(timezone));
    const start = inZone(startDate);
    const end = inZone(endDate);
    const offsets = new Set([start.format("Z"), end.format("Z")]);
    return {
        start: start.format(SQL_DATETIME_FORMAT_WITHOUT_SECOND),
        end: end.format(SQL_DATETIME_FORMAT_WITHOUT_SECOND),
        // Two offsets if the clock changes during the window.
        offset: [...offsets].map((offset) => `UTC${offset}`).join(" / "),
    };
}
