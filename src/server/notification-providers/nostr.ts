// @ts-nocheck

import { log } from "@/server/logger";
import { DeliveryError } from "@/server/notification-error";
import NotificationProvider from "@/server/notification-providers/notification-provider";
import { finalizeEvent, Relay, nip19, nip59 } from "nostr-tools";

class Nostr extends NotificationProvider {
    name = "nostr";

    /**
     * @inheritdoc
     */
    async send(notification, msg, monitorJSON = null, heartbeatJSON = null) {
        const senderPrivateKey = await this.getPrivateKey(notification.sender);
        const recipientsPublicKeys = await this.getPublicKeys(notification.recipients);

        // Create NIP-59 gift-wrapped events for each recipient
        // This uses NIP-17 kind 14 (private direct message) wrapped with NIP-59
        // to prevent metadata leakage (sender/recipient public keys are hidden)
        const createdAt = Math.floor(Date.now() / 1000);
        const events = [];
        for (const recipientPublicKey of recipientsPublicKeys) {
            const event = {
                kind: 14, // NIP-17 private direct message
                created_at: createdAt,
                tags: [["p", recipientPublicKey]],
                content: msg,
            };
            try {
                const wrappedEvent = nip59.wrapEvent(event, senderPrivateKey, recipientPublicKey);
                events.push(wrappedEvent);
            } catch (error) {
                throw new DeliveryError("Failed to create a gift-wrapped event for a recipient");
            }
        }

        // Publish events to each relay
        const relays = notification.relays.split("\n");
        let successfulRelays = 0;
        for (const relayUrl of relays) {
            this.interruption?.throwIfAborted();
            const relay = new Relay(relayUrl);
            const giveUp = () => {
                relay.close();
                // `close` leaves a connection alone that is not open yet.
                relay.ws?.close();
            };
            this.interruption?.addEventListener("abort", giveUp, { once: true });
            try {
                await relay.connect();
                this.interruption?.throwIfAborted();
                let eventIndex = 0;

                // Authenticate to the relay, if required
                try {
                    await relay.publish(events[0]);
                    eventIndex = 1;
                } catch (error) {
                    this.interruption?.throwIfAborted();
                    if (relay.challenge) {
                        await relay.auth(async (evt) => {
                            return finalizeEvent(evt, senderPrivateKey);
                        });
                    }
                }

                try {
                    for (let i = eventIndex; i < events.length; i++) {
                        this.interruption?.throwIfAborted();
                        await relay.publish(events[i]);
                    }
                    successfulRelays++;
                } catch (error) {
                    this.interruption?.throwIfAborted();
                    log.error("nostr", `Failed to publish event to ${URL.parse(relayUrl)?.host ?? "a relay"}`);
                }
            } finally {
                this.interruption?.removeEventListener("abort", giveUp);
                relay.close();
            }
        }

        // Report success or failure
        if (successfulRelays === 0) {
            throw new DeliveryError("Failed to connect to any relays.");
        }
        return `${successfulRelays}/${relays.length} relays connected.`;
    }

    /**
     * Get the private key for the sender
     * @param {string} sender Sender to retrieve key for
     * @returns {nip19.DecodeResult} Private key
     */
    async getPrivateKey(sender) {
        try {
            const senderDecodeResult = await nip19.decode(sender);
            const { data } = senderDecodeResult;
            return data;
        } catch (error) {
            throw new DeliveryError("Failed to decode the private key of the sender");
        }
    }

    /**
     * Get public keys for recipients
     * @param {string} recipients Newline delimited list of recipients
     * @returns {Promise<nip19.DecodeResult[]>} Public keys
     */
    async getPublicKeys(recipients) {
        const recipientsList = recipients.split("\n");
        const publicKeys = [];
        for (const recipient of recipientsList) {
            try {
                const recipientDecodeResult = await nip19.decode(recipient);
                const { type, data } = recipientDecodeResult;
                if (type === "npub") {
                    publicKeys.push(data);
                } else {
                    throw new DeliveryError("The recipient is not an npub");
                }
            } catch (error) {
                throw new DeliveryError(`Recipient ${publicKeys.length + 1} is not an npub`);
            }
        }
        return publicKeys;
    }
}

export default Nostr;
