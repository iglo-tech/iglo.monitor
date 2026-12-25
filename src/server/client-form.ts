import * as Effect from "effect/Effect";
import { RequestRefused } from "@/server/socket-session";

const NOT_A_FORM = "The form must be an object";

export const isForm = (value: unknown): value is object =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** Refuses a text, a number or a list. Without this check they are saved as a form without values. */
export const readForm = (value: unknown): Effect.Effect<object, RequestRefused> =>
    isForm(value) ? Effect.succeed(value) : Effect.fail(new RequestRefused({ message: NOT_A_FORM }));

/** The same for code that is not rewritten yet. */
export function checkForm(form: unknown) {
    if (!isForm(form)) {
        throw new Error(NOT_A_FORM);
    }
}
