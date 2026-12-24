import * as Schema from "effect/Schema";
import { DeliveryError } from "@/server/notification-error";

/**
 * A message was not delivered. The cause can contain private settings, so nothing prints it: the caller of the
 * provider turns it into the text that the owner sees, see `notification-error.ts`.
 */
export class DeliveryFailed extends Schema.TaggedError<DeliveryFailed>()("DeliveryFailed", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {
    static readonly from = (cause: unknown) => new DeliveryFailed({ message: "The delivery failed", cause });

    /** With a fixed text of ours. What the service answered goes into `reply`. */
    static readonly because = (text: string, reply?: unknown) => DeliveryFailed.from(new DeliveryError(text, reply));
}
