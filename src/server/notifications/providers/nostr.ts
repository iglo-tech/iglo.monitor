import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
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
        Effect.flatMap((decoded) =>
            decoded.type === "nsec"
                ? Effect.succeed(decoded.data)
                : failWith("The sender key must be a private key (nsec)")
        )
    );

const recipientKey = Effect.fnUntraced(function* (recipient: string, index: number) {
    const fail = failWithNumber("Recipient ", index + 1, " is not an npub");
    const decoded = yield* Effect.try(() => nip19.decode(recipient)).pipe(Effect.catch(() => fail));
    return decoded.type === "npub" ? decoded.data : yield* fail;
});

const relayAt = (address: string) =>
    Effect.try(() => {
        const relay = new Relay(address);
        // The library would write a notice with the address to the console.
        relay.onnotice = Function.constVoid;
        return relay;
    }).pipe(Effect.catch(() => failWith("The address of a relay is not valid")));

/** The connection ends with the delivery, also if that is interrupted before the relay has answered. */
const connectTo = (address: string) =>
    Effect.acquireRelease(relayAt(address), (relay) =>
        Effect.sync(() => {
            relay.close();
            // `close` leaves a connection alone that is not open yet.
            const socket: unknown = relay["ws"];
            // oxlint-disable-next-line @nkzw/no-instanceof -- The library hides the type of its socket.
            if (socket instanceof WebSocket) {
                socket.close();
            }
        })
    ).pipe(
        Effect.tap((relay) =>
            tryDelivery(() => relay.connect()).pipe(
                Effect.timeoutOrElse({
                    duration: "10 seconds",
                    orElse: () => failWith("A relay did not answer in time"),
                })
            )
        )
    );

/** Fails if the relay does not take all events. */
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
    yield* Effect.forEach(isFirstPublished ? others : events, publish, { discard: true }).pipe(
        Effect.catch(() => failWith("A relay did not take the message"))
    );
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

        const relays = settings.relays.split("\n").filter((address) => address.trim() !== "");
        if (relays.length === 0) {
            return yield* failWith("The address of a relay is not valid");
        }
        // At the same time, so that a relay that hangs does not delay the others.
        const results = yield* Effect.forEach(
            relays,
            (address) =>
                publishAll(address, events, key).pipe(
                    Effect.tapError(({ message }) =>
                        Effect.logError(
                            `Failed to publish event to ${URL.parse(address)?.host ?? "a relay"}: ${message}`
                        )
                    ),
                    // The other relays can still take the message.
                    Effect.result
                ),
            { concurrency: "unbounded" }
        ).pipe(Effect.annotateLogs(logModule("nostr")));
        const [successful, failures] = Arr.separate(results);
        if (successful.length === 0) {
            return yield* Effect.fail(failures[0]);
        }
        return `${successful.length}/${relays.length} relays connected.`;
    })
);
