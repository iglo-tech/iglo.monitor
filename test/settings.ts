import { Settings } from "@/server/settings";
import type { SQLiteStore } from "@/server/sqlite-store";

/** The settings of a server without its runtime. Dispose of them before the store closes. */
export function makeSettings(store: SQLiteStore) {
    const settings = new Settings(store);
    return Object.assign(settings, {
        clearCache: () => {
            settings.cacheList = {};
            return Promise.resolve();
        },
        dispose: () => {
            settings.stopCacheCleaner();
            return Promise.resolve();
        },
    });
}
