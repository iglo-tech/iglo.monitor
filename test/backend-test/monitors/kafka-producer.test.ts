import { expect, spyOn, test } from "bun:test";
import { Kafka } from "kafkajs";
import type { Producer } from "kafkajs";
import { kafkaStandIn } from "@/../test/integration-test/contracts/stand-ins/kafka";
import { asClass } from "@/../test/prepared-checks";
import { UP } from "@/constants";
import { kafkaProducerCheck } from "@/server/monitor-types/kafka-producer";

const settingsFor = (port: number) => ({
    kafkaProducerBrokers: JSON.stringify([`127.0.0.1:${port}`]),
    kafkaProducerTopic: "shop",
    kafkaProducerMessage: "open",
    kafkaProducerSaslOptions: '{"mechanism":"None"}',
    timeout: 1,
});

/** Producers whose disconnect never ends. The test holds them, so that no garbage collector closes a connection. */
function hangingProducers() {
    const producers: Array<Producer> = [];
    const { producer }: { producer: (this: Kafka, ...args: Parameters<Kafka["producer"]>) => Producer } =
        Kafka.prototype;
    const spy = spyOn(Kafka.prototype, "producer").mockImplementation(function (this: Kafka, config) {
        const made: Producer = producer.call(this, config);
        made.disconnect = () => new Promise(() => {});
        producers.push(made);
        return made;
    });
    return { producers, [Symbol.dispose]: () => spy.mockRestore() };
}

test.each([
    ["a message that was sent", undefined, 0],
    ["a message without an answer", "produce", 1000],
] as const)(
    "%s ends in time and closes its connections, also if the disconnect hangs",
    async (_name, mutedAt, from) => {
        using broker = kafkaStandIn(mutedAt === undefined ? {} : { mutedAt });
        using hanging = hangingProducers();
        const beat = {};
        const start = performance.now();
        const failure = await asClass(kafkaProducerCheck)
            .check(settingsFor(broker.port), beat)
            .then(() => null, String);
        const took = performance.now() - start;
        expect(failure === null).toBe(mutedAt === undefined);
        expect(beat).toEqual(
            mutedAt === undefined ? { status: UP, msg: "Message sent successfully", ping: expect.any(Number) } : {}
        );
        // The time limit, and the second that a driver gets to end on its own.
        expect(took).toBeGreaterThanOrEqual(from / 2);
        expect(took).toBeLessThan(2900);
        expect(await broker.allClosed(500)).toBe(true);
        expect(hanging.producers).toHaveLength(1);
    }
);
