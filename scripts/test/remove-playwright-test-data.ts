import fs from "fs";

// The Playwright config passes the data directory of the server it starts.
fs.rmSync(process.env.IGLO_E2E_DATA_DIR || "./data/playwright-test", {
    recursive: true,
    force: true,
});
