import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { programProxies } from "@/server/http-client";
import { DeliveryError, describeDeliveryError } from "@/server/notification-error";

/**
 * A message was not delivered. It has only the text for the owner, never the error of the library or the answer of the
 * service. `failDelivery` and its helpers are the only way to make one, and they clean the text first.
 */
export class DeliveryFailed extends Schema.TaggedError<DeliveryFailed>()("DeliveryFailed", {
    message: Schema.String,
}) {}

/**
 * What is private in the current delivery: the stored settings and the content of the message. Each delivery has its own.
 *
 * @effect-leakable-service
 */
export class CurrentDelivery extends Context.Service<CurrentDelivery, Parameters<typeof describeDeliveryError>[1]>()(
    "iglo.monitor/notifications/CurrentDelivery"
) {}

/** Fails for any reason. See `notification-error.ts` for what the owner sees of it. */
export const failDelivery = (reason: unknown) =>
    CurrentDelivery.use((delivery) => {
        const { message, stack } = describeDeliveryError(reason, delivery);
        // The stack has only our text and the places in the code.
        return Effect.fail(Object.assign(new DeliveryFailed({ message }), { stack }));
    });

/** Only a text that is written in the code. A `string`, or a template with one in it, becomes `never`. */
type FixedText<T extends string> = T extends unknown
    ? Record<never, never> extends Record<T, true>
        ? never
        : T
    : never;

/** Fails with a fixed text of ours, which is shown as it is. What the service answered goes into `reply`. */
export const failWith = <const T extends string>(text: T & FixedText<T>, reply?: unknown) =>
    failDelivery(new DeliveryError(text, reply));

/** Like `failWith`, for a text of ours with a number of the answer in it. */
export const failWithNumber = <const B extends string, const A extends string>(
    before: B & FixedText<B>,
    value: number,
    after: A & FixedText<A>,
    reply?: unknown
) => failDelivery(new DeliveryError(`${before}${value}${after}`, reply));

/** The service can have accepted a message whose delivery was ended. */
export const STOPPED = "The server stopped before the service confirmed the message";
export const failStopped = Effect.suspend(() => Effect.fail(new DeliveryFailed({ message: STOPPED })));

/** Like `failWith`. The text is `otherwise` if the answer is left out of it, or has no text. */
export const failWithAnswer = <const T extends string, const U extends string>(
    text: T & FixedText<T>,
    reply: unknown,
    otherwise: U & FixedText<U>
) =>
    CurrentDelivery.use((delivery) => {
        const error = new DeliveryError(text, reply);
        const isLeftOut = describeDeliveryError(error, delivery).message === text;
        return failDelivery(isLeftOut ? new DeliveryError(otherwise) : error);
    });

/** For a token that the service issued during the delivery. It is private like a setting. */
export const hidingIssued =
    (issuedToken: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.updateService(effect, CurrentDelivery, (delivery) => ({
            ...delivery,
            notification: Object.assign({}, delivery.notification, { issuedToken }),
        }));

/** For a delivery through another program, whose errors can repeat the login of a proxy in its environment. */
export const hidingProgramProxies = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.updateService(effect, CurrentDelivery, (delivery) => ({ ...delivery, programProxies: programProxies() }));

/** Runs a call of a library. The signal aborts when the delivery is interrupted. */
export const tryDelivery = <A>(run: (signal: AbortSignal) => PromiseLike<A>) =>
    Effect.tryPromise(run).pipe(Effect.catch(({ cause }) => failDelivery(cause)));
