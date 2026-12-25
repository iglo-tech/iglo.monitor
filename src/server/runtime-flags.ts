// The build replaces the literal `process.env.NODE_ENV`, so the environment cannot switch the executable to
// development mode and its unauthenticated `/_e2e` routes. Do not read it in another way.
export const nodeEnv = process.env.NODE_ENV || "production";
export const isDev = nodeEnv === "development";
export const isNode = Boolean(process.versions.node);

/** What child processes find in their environment when the owner did not set it. */
export function setEnvironmentDefaults() {
    if (!process.env.NODE_ENV) {
        process.env.NODE_ENV = "production";
    }
    if (!process.env.IGLO_MONITOR_WS_ORIGIN_CHECK) {
        process.env.IGLO_MONITOR_WS_ORIGIN_CHECK = "cors-like";
    }
}

/** Child programs get only the settings they need. Call it once the configuration is read. */
export function removeOwnSettingsFromEnvironment() {
    delete process.env.IGLO_MONITOR_CLOUDFLARED_TOKEN;
    delete process.env.IGLO_MONITOR_SSL_KEY_PASSPHRASE;
    delete process.env.SSL_KEY_PASSPHRASE;
    delete process.env.notification_proxy;
    delete process.env.NOTIFICATION_PROXY;
}
