import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { RabbitMQContainer } from "@testcontainers/rabbitmq";
import type { StartedRabbitMQContainer } from "@testcontainers/rabbitmq";
import { asClass } from "@/../test/prepared-checks";
import { UP } from "@/constants";
import { rabbitMqCheck } from "@/server/monitor-types/rabbitmq";

setDefaultTimeout(120_000);

const check = async (nodes: Array<string>, rabbitmqPassword = "guest") => {
    const beat = {};
    const settings = { rabbitmqNodes: JSON.stringify(nodes), rabbitmqUsername: "guest", rabbitmqPassword };
    await asClass(rabbitMqCheck).check({ ...settings, timeout: 10 }, beat);
    return beat;
};

// The contracts have the rest: several nodes, alarms and time limits.
describe.skipIf(!!process.env.CI && (process.platform !== "linux" || process.arch !== "x64"))("RabbitMQ", () => {
    let container: StartedRabbitMQContainer;
    let node: string;

    beforeAll(async () => {
        container = await new RabbitMQContainer().withStartupTimeout(90_000).start();
        node = `http://${container.getHost()}:${container.getMappedPort(15_672)}`;
    });

    afterAll(async () => {
        await container?.stop();
    });

    test("a healthy node is up", async () => {
        expect(await check([node])).toEqual({
            status: UP,
            msg: "Node is reachable and there are no alerts in the cluster",
        });
    });

    test("a healthy node after one that cannot be reached is up", async () => {
        expect(await check(["http://127.0.0.1:1", node])).toEqual({
            status: UP,
            msg: "One of the 2 nodes is reachable and there are no alerts in the cluster",
        });
    });

    test("a wrong password is down", async () => {
        await expect(check([node], "wrong")).rejects.toThrow("All 1 nodes failed because Node 1: ");
    });
});
