import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { HttpClientResponse } from "@/server/http-client";
import { CurrentDelivery, failWith } from "@/server/notifications/delivery-failed";
import type { DeliveryFailed } from "@/server/notifications/delivery-failed";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import type { SettingsStore } from "@/server/services/settings-store";

export type ProviderServices = OutgoingHttp | SettingsStore;

/** A service that messages can be sent to. */
export interface Provider {
    /** The `type` of a stored notification. */
    readonly type: string;
    /** Sends a message with the stored settings, and returns the text for the owner. */
    readonly send: (settings: unknown, message: Message) => Effect.Effect<string, DeliveryFailed, ProviderServices>;
}

/** A setting that is only passed on, or only checked for being set. Any stored value works. */
export const anySetting = Schema.optional(Schema.Unknown);
/** A setting that is read as text. */
export const textSetting = Schema.optional(Schema.NullOr(Schema.String));

/** Fails because of a stored value that can never work. The text does not repeat the value. */
export const failWrongType = () => failWith("A setting of the notification has the wrong type");

/** A setting that has to be text, with a default if it is not set. */
export const textOr = (value: unknown, fallback: string) => {
    const text = value || fallback;
    return typeof text === "string" ? Effect.succeed(text) : failWrongType();
};

/** The addresses of a list with commas, or nothing if it is empty. */
export const mailAddresses = (list: unknown) =>
    Effect.map(textOr(list, ""), (text) =>
        text ? text.split(",").map((address) => ({ email: address.trim() })) : undefined
    );

/** A template of the owner, without the whitespace around it. It is empty if there is none. */
export const templateSetting = (value: unknown) => {
    if (typeof value === "string") {
        return Effect.succeed(value.trim());
    }
    return value === undefined || value === null ? Effect.succeed("") : failWrongType();
};

/** `settings` has to accept every stored value that can be delivered, also those of old versions. */
export function defineProvider<A, I>(
    type: string,
    settings: Schema.Codec<A, I>,
    send: (settings: A, message: Message) => Effect.Effect<string, DeliveryFailed, ProviderServices | CurrentDelivery>
): Provider {
    const decode = Schema.decodeUnknownEffect(settings);
    return {
        type,
        send: Effect.fn(`Provider.${type}`)(
            function* (stored: unknown, message: Message) {
                const decoded = yield* decode(stored).pipe(Effect.catch(failWrongType));
                return yield* send(decoded, message);
            },
            (delivery, notification, { text, monitor, heartbeat }) =>
                OutgoingHttp.use(({ proxy }) =>
                    Effect.provideService(delivery, CurrentDelivery, {
                        notification,
                        message: text,
                        monitor,
                        heartbeat,
                        proxy,
                    })
                )
        ),
    };
}

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** The answer of a service. The HTTP client leaves JSON as text if it has another content type. */
export const answerOf = ({ data }: HttpClientResponse) => Option.getOrElse(parseJson(data), () => data);

/** Reads the JSON object that an owner can enter as additional headers. */
export const parseHeaders = (text: unknown) =>
    Effect.try(() => {
        const headers: unknown = JSON.parse(String(text));
        const entries: Array<[string, unknown]> = Object.entries(headers ?? {});
        return entries;
    }).pipe(Effect.catch(() => failWith("Additional Headers is not a valid JSON")));
