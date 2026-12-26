import * as Effect from "effect/Effect";
import { RequestRefused } from "@/server/socket-session";

export const isForm = (value: unknown): value is object =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** Refuses a text, a number or a list. Without this check they are saved as a form without values. */
export const readForm = (value: unknown): Effect.Effect<object, RequestRefused> =>
    isForm(value) ? Effect.succeed(value) : Effect.fail(new RequestRefused({ message: "The form must be an object" }));
