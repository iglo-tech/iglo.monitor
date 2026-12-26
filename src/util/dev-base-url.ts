// Only a build for a dev container defines these.
declare const DEVCONTAINER: string | undefined;
declare const CODESPACE_NAME: string;
declare const GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: string;

let cachedDevBaseURL: string | undefined;

/**
 * Are we currently running in a dev container?
 * @returns {boolean} Running in dev container?
 */
export function isDevContainer() {
    return typeof DEVCONTAINER === "string" && DEVCONTAINER === "1";
}

/**
 * Supports GitHub Codespaces only currently
 * @returns {string} Dev container server hostname
 */
export function getDevContainerServerHostname() {
    if (!isDevContainer()) {
        return "";
    }

    return CODESPACE_NAME + "-3001." + GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN;
}

/**
 * Resolve the development backend base URL for API calls and static assets.
 * Mainly used for dev, because the backend and the frontend are on different ports.
 * @returns {string} Base URL, or empty string when the current origin should be used.
 */
export function getDevBaseURL() {
    if (cachedDevBaseURL !== undefined) {
        return cachedDevBaseURL;
    }

    const env = process.env.NODE_ENV || "production";
    if (typeof window === "undefined" || typeof location === "undefined") {
        cachedDevBaseURL = "";
        return cachedDevBaseURL;
    }

    if (env === "development" && isDevContainer()) {
        cachedDevBaseURL = location.protocol + "//" + getDevContainerServerHostname();
    } else if (env === "development" || (typeof localStorage !== "undefined" && localStorage.dev === "dev")) {
        cachedDevBaseURL = location.protocol + "//" + location.hostname + ":3001";
    } else {
        cachedDevBaseURL = "";
    }

    return cachedDevBaseURL;
}
