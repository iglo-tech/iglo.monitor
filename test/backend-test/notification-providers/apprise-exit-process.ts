// A process that exits while Apprise still delivers, for `unconfirmed-delivery.test.ts`.
import fs from "node:fs";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";

const [pids = ""] = process.argv.slice(2);

void sendNotification(testRegistry(), { type: "apprise", appriseURL: "json://target.test" }, "Contract Testing");
while (!fs.existsSync(pids) || fs.readFileSync(pids, "utf8") === "") {
    await Bun.sleep(10);
}
process.exit(0);
