import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { finalizeEvent, nip19, nip59, Relay } from "nostr-tools";
import type { NostrEvent } from "nostr-tools";
import { failDelivery, failWith, failWithNumber, tryDelivery } from "@/server/notifications/delivery-failed";
import { defineProvider } from "@/server/notifications/provider";
import { logModule } from "@/server/services/logging";

const Settings = Schema.Struct({ sender: Schema.String, recipients: Schema.String, relays: Schema.String });

const senderKey = (sender: string) =>
    Effect.try(() => nip19.decode(sender)).pipe(
        Effect.catch(() => failWith("Failed to decode the private key of the sender")),
        Effect.flatMap((decoded) => {
            if (decoded.type === "nsec") {
                return Effect.succeed(decoded.data);
            }
            return typeof decoded.data === "string"
                ? Effect.succeed(Uint8Array.fromHex(decoded.data))
                : failWith("Failed to create a gift-wrapped event for a recipient");
        })
    );

const recipientKey = Effect.fnUntraced(function* (recipient: string, index: number) {
    const fail = failWithNumber("Recipient ", index + 1, " is not an npub");
    const decoded = yield* Effect.try(() => nip19.decode(recipient)).pipe(Effect.catch(() => fail));
    return decoded.type === "npub" ? decoded.data : yield* fail;
});

/** The connection ends with the delivery, also if that is interrupted before the relay has answered. */
const connectTo = (address: string) =>
    Effect.acquireRelease(
        Effect.sync(() => new Relay(address)),
        (relay) =>
            Effect.sync(() => {
                relay.close();
                // `close` leaves a connection alone that is not open yet.
                const socket: unknown = relay["ws"];
                // oxlint-disable-next-line @nkzw/no-instanceof -- The library hides the type of its socket.
                if (socket instanceof WebSocket) {
                    socket.close();
                }
            })
    ).pipe(Effect.tap((relay) => tryDelivery(() => relay.connect())));

/** Whether the relay took all events. */
const publishAll = Effect.fnUntraced(function* (address: string, events: Array<NostrEvent>, key: Uint8Array) {
    const relay = yield* connectTo(address);
    const publish = (event: NostrEvent) => Effect.tryPromise(() => relay.publish(event));
    const [first, ...others] = events;
    // A relay may ask for a login first.
    const isFirstPublished = yield* Effect.isSuccess(publish(first));
    if (!isFirstPublished && relay["challenge"]) {
        yield* Effect.tryPromise(() => relay.auth(async (event) => finalizeEvent(event, key))).pipe(
            Effect.catch(({ cause }) => failDelivery(cause))
        );
    }
    return yield* Effect.isSuccess(Effect.forEach(isFirstPublished ? others : events, publish, { discard: true }));
}, Effect.scoped);

export default defineProvider(
    "nostr",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const key = yield* senderKey(settings.sender);
        const recipients = yield* Effect.forEach(settings.recipients.split("\n"), recipientKey);
        const createdAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        // A private message (NIP-17, kind 14) in a wrapping (NIP-59) that hides the sender and the recipient.
        const events = yield* Effect.try(() =>
            recipients.map((recipient) =>
                nip59.wrapEvent(
                    { kind: 14, created_at: createdAt, tags: [["p", recipient]], content: text },
                    key,
                    recipient
                )
            )
        ).pipe(Effect.catch(() => failWith("Failed to create a gift-wrapped event for a recipient")));

        const relays = settings.relays.split("\n");
        const results = yield* Effect.forEach(relays, (address) =>
            publishAll(address, events, key).pipe(
                Effect.tap((isPublished) =>
                    isPublished
                        ? Effect.void
                        : Effect.logError(`Failed to publish event to ${URL.parse(address)?.host ?? "a relay"}`)
                )
            )
        ).pipe(Effect.annotateLogs(logModule("nostr")));
        const successful = results.filter(Boolean).length;
        return successful === 0
            ? yield* failWith("Failed to connect to any relays.")
            : `${successful}/${relays.length} relays connected.`;
    })
);
