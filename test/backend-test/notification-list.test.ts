import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sendNotificationList } from "@/server/client";
import { toNotificationInput } from "@/server/notification";
import { NotificationRepository } from "@/server/repositories/notifications";
import { makeRepositories } from "@/../test/repositories";
import { SQLiteStore } from "@/server/sqlite-store";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";

test("the notification list payload carries the stored default flag", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-notification-list-"));
    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });

    const repositories = makeRepositories(store);

    try {
        await store.connect({
            sqlitePath: path.join(directory, "kuma.db"),
            templatePath: path.join(process.cwd(), "out/kuma.db"),
            testMode: true,
        });
        await store.exec("INSERT INTO user (id, username, password, active) VALUES (1, 'owner', 'x', 1)");
        for (const form of [
            { name: "default", type: "webhook", isDefault: true },
            { name: "optional", type: "webhook", isDefault: false },
        ]) {
            await repositories.runPromise(
                NotificationRepository.use(({ add }) => add(toNotificationInput(form), false, 1))
            );
        }

        const emissions: [string, { name: string }[]][] = [];
        const io = {
            to: () => ({ emit: (event: string, payload: { name: string }[]) => emissions.push([event, payload]) }),
        };
        await sendNotificationList(repositories, io, { userID: 1 });

        for (const [, list] of emissions) {
            list.sort((a, b) => a.name.localeCompare(b.name));
        }

        expect(emissions).toEqual([
            [
                "notificationList",
                [
                    expect.objectContaining({ name: "default", isDefault: true, active: true }),
                    expect.objectContaining({ name: "optional", isDefault: false, active: true }),
                ],
            ],
        ]);
    } finally {
        await repositories.dispose();
        await store.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
