import { PrivateText } from "@/server/private-text";
import { errorMessage } from "@/server/services/error-message";

// Comparing more values takes long, and no event has that many.
const MAX_VALUES = 1000;
const MAX_LENGTH = 500;

/** Every name and value in what a client sent, or nothing if there are too many of them. */
function valuesIn(sent: ReadonlyArray<unknown>) {
    const rest: Array<unknown> = [...sent];
    const values = new Set<string>();
    while (rest.length > 0 && rest.length + values.size <= MAX_VALUES) {
        const value = rest.pop();
        if (typeof value === "object" && value !== null) {
            const entries: Array<[string, unknown]> = Object.entries(value);
            if (entries.length > MAX_VALUES) {
                return undefined;
            }
            rest.push(...entries.flat());
        } else if (value !== null && value !== undefined && value !== "") {
            values.add(String(value));
        }
    }
    return rest.length === 0 ? values : undefined;
}

/** Whether a text has a value of the client in it. Even one letter counts. */
function hasValue(text: string, values: ReadonlySet<string>) {
    const lowerCase = text.toLowerCase();
    const secrets = new PrivateText();
    for (const value of values) {
        if ([value, JSON.stringify(value).slice(1, -1)].some((form) => lowerCase.includes(form.toLowerCase()))) {
            return true;
        }
        secrets.addText(value);
    }
    return secrets.isIn(text);
}

const HIDDEN = "The text of the error is hidden.";

/** The places in the code. The text of the error comes first in a stack, and can have several lines. */
function places(cause: unknown, message: string) {
    const stack = cause instanceof Error ? (cause.stack ?? "") : "";
    const start = stack.indexOf(message);
    const lines = start === -1 ? [] : stack.slice(start + message.length).split("\n");
    return lines.filter((line) => /^\s+at /.test(line));
}

/**
 * What the log may say about an event that failed: the places in the code, and the text of the error unless it has
 * something in it that the client sent.
 */
export function describeListenerFailure(cause: unknown, sent: ReadonlyArray<unknown>) {
    const message = errorMessage(cause);
    const values = message.length <= MAX_LENGTH ? valuesIn(sent) : undefined;
    const isPublic = values !== undefined && !hasValue(message, values);
    return [isPublic ? message : HIDDEN, ...places(cause, message)].join("\n");
}

/** The same for a failure outside of the listeners. It compares nothing, because the comparison itself can have failed. */
export const describeUnexpectedFailure = (cause: unknown) =>
    [HIDDEN, ...(cause instanceof Error ? places(cause, cause.message) : [])].join("\n");
