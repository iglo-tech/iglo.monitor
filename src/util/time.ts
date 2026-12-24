/** Whether a stored time of day, such as "10:30", can be read. */
export function isTimeOfDay(time: unknown) {
    const [, hours, minutes] = /^(\d{1,2}):(\d{1,2})(?::\d{1,2}(?:\.\d+)?)?$/.exec(String(time)) ?? [];
    return Number(hours) < 24 && Number(minutes) < 60;
}

export function parseTimeObject(time: string) {
    if (!time) {
        return { hours: 0, minutes: 0 };
    }

    const values = time.split(":");
    if (values.length < 2) {
        throw new Error("parseVueDatePickerTimeFormat: Invalid Time");
    }

    const result = { hours: parseInt(values[0]), minutes: parseInt(values[1]), seconds: 0 };
    if (values.length >= 3) {
        result.seconds = parseInt(values[2]);
    }
    return result;
}

export function parseTimeFromTimeObject(
    obj: { hours: number | string; minutes: number | string; seconds?: number | string } | null | undefined
) {
    if (!obj) {
        return obj;
    }

    let result = obj.hours.toString().padStart(2, "0") + ":" + obj.minutes.toString().padStart(2, "0");
    if (obj.seconds) {
        result += ":" + obj.seconds.toString().padStart(2, "0");
    }
    return result;
}
