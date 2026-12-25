// A process that exits while Apprise still delivers, for `unconfirmed-delivery.test.ts`.
import fs from "node:fs";
import { runApprise } from "@/server/apprise-program";

const [pids = ""] = process.argv.slice(2);

void runApprise([]);
while (!fs.existsSync(pids) || fs.readFileSync(pids, "utf8") === "") {
    await Bun.sleep(10);
}
process.exit(0);
