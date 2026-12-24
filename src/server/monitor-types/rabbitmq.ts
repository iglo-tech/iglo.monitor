// @ts-nocheck

import { CheckError, checkError, describeConnectionError, hostOf, secretsOfMonitor } from "@/server/connection-error";
import { MonitorType } from "@/server/monitor-types/monitor-type";
import { log } from "@/server/logger";
import { UP } from "@/constants";
import { axiosAbortSignal } from "@/server/http-utils";
import httpClient from "@/server/http-client";

class RabbitMqMonitorType extends MonitorType {
    name = "rabbitmq";

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, server) {
        let baseUrls = [];
        try {
            baseUrls = JSON.parse(monitor.rabbitmqNodes);
        } catch (error) {
            throw new CheckError("Invalid RabbitMQ Nodes");
        }

        if (baseUrls.length === 0) {
            throw new CheckError("No RabbitMQ nodes configured");
        }

        const errors = [];
        const nodeTimeout = (monitor.timeout ?? 20) / baseUrls.length;

        for (let i = 0; i < baseUrls.length; i++) {
            const baseUrl = baseUrls[i];
            const nodeIndex = i + 1;

            try {
                await this.checkSingleNode(monitor, baseUrl, `${nodeIndex}/${baseUrls.length}`, nodeTimeout);
                // If checkSingleNode succeeds (doesn't throw), set heartbeat to UP
                heartbeat.status = UP;
                heartbeat.msg =
                    baseUrls.length === 1
                        ? "Node is reachable and there are no alerts in the cluster"
                        : `One of the ${baseUrls.length} nodes is reachable and there are no alerts in the cluster`;
                return;
            } catch (error) {
                const reason = describeConnectionError(error, secretsOfMonitor(monitor), hostOf(baseUrl));
                log.warn(this.name, `Node ${nodeIndex}: ${reason}`);
                errors.push(`Node ${nodeIndex}: ${reason}`);
            }
        }

        // If we reach here, all nodes failed
        throw new CheckError(`All ${errors.length} nodes failed because ${errors.join("; ")}`);
    }

    /**
     * Check a single RabbitMQ node
     * @param {object} monitor Monitor configuration
     * @param {string} baseUrl Base URL of the RabbitMQ node
     * @param {string} nodeInfo Node index info for logging (e.g., "1/3")
     * @param {number} timeout Node timeout in seconds
     * @returns {Promise<void>}
     * @throws {Error} If the node check fails
     */
    async checkSingleNode(monitor, baseUrl, nodeInfo, timeout = monitor.timeout) {
        // Without a trailing slash, path in baseUrl will be removed. https://example.com/api -> https://example.com
        let normalizedUrl = baseUrl;
        if (!normalizedUrl.endsWith("/")) {
            normalizedUrl += "/";
        }

        const options = {
            // Do not start with slash, it will strip the trailing slash from baseUrl
            url: new URL("api/health/checks/alarms/", normalizedUrl).href,
            method: "get",
            timeout: timeout * 1000,
            headers: {
                Accept: "application/json",
                Authorization:
                    "Basic " +
                    Buffer.from(`${monitor.rabbitmqUsername || ""}:${monitor.rabbitmqPassword || ""}`).toString(
                        "base64"
                    ),
            },
            signal: axiosAbortSignal(timeout * 1000),
            // Capture reason for 503 status
            validateStatus: (status) => status === 200 || status === 503,
        };

        log.debug("monitor", `[${monitor.name}] Checking node ${nodeInfo}: ${hostOf(baseUrl)}`);

        try {
            const res = await httpClient.request(options);
            log.debug("monitor", `[${monitor.name}] Axios Response: status=${res.status}`);

            if (res.status === 200) {
                log.debug("monitor", `[${monitor.name}] Node ${nodeInfo} is healthy`);
                // Success - return without error
            } else if (res.status === 503) {
                throw Object.assign(new Error(res.data.reason), { code: "HTTP 503" });
            } else {
                throw checkError`${res.status} - ${res.statusText}`;
            }
        } catch (error) {
            if (httpClient.isCancel(error)) {
                throw new CheckError("Request timed out");
            } else if (error instanceof CheckError || error.name === "HttpClientError") {
                // Re-throw with the original error message if it's already formatted
                throw error;
            } else {
                throw Object.assign(new Error(error.message), { code: error.code });
            }
        }
    }
}

export { RabbitMqMonitorType };
