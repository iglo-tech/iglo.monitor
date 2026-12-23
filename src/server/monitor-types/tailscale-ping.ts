// @ts-nocheck

import { CheckError, checkError } from "@/server/connection-error";
import { MonitorType } from "@/server/monitor-types/monitor-type";
import { UP } from "@/constants";
import { runCommand } from "@/server/process-helper";

class TailscalePing extends MonitorType {
    name = "tailscale-ping";

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, _server) {
        try {
            let tailscaleOutput = await this.runTailscalePing(monitor.hostname, monitor.timeout ?? 20);
            this.parseTailscaleOutput(tailscaleOutput, heartbeat);
        } catch (err) {
            // trigger log function somewhere to display a notification or alert to the user (but how?)
            throw checkError`Error checking Tailscale ping: ${err.name}: ${err}`;
        }
    }

    /**
     * Runs the Tailscale ping command to the given URL.
     * @param {string} hostname The hostname to ping.
     * @param {number} timeoutSeconds Maximum command duration in seconds
     * @returns {Promise<string>} A Promise that resolves to the output of the Tailscale ping command
     * @throws Will throw an error if the command execution encounters any error.
     */
    async runTailscalePing(hostname, timeoutSeconds) {
        let res = await runCommand("tailscale", ["ping", "--c", "1", hostname], {
            timeout: timeoutSeconds * 1000,
        });
        if (res.stderr && res.code !== 0) {
            throw checkError`Error in output: ${res.stderr}`;
        }
        if (res.stdout) {
            return res.stdout;
        } else {
            throw new CheckError("No output from Tailscale ping");
        }
    }

    /**
     * Parses the output of the Tailscale ping command to update the heartbeat.
     * @param {string} tailscaleOutput The output of the Tailscale ping command.
     * @param {object} heartbeat The heartbeat object to update.
     * @returns {void}
     * @throws Will throw an eror if the output contains any unexpected string.
     */
    parseTailscaleOutput(tailscaleOutput, heartbeat) {
        let lines = tailscaleOutput.split("\n");

        for (let line of lines) {
            if (line.includes("pong from")) {
                heartbeat.status = UP;
                let time = line.split(" in ")[1].split(" ")[0];
                heartbeat.ping = parseInt(time);
                heartbeat.msg = "OK";
                break;
            } else if (line.includes("timed out")) {
                throw checkError`Ping timed out: "${line}"`;
                // Immediately throws upon "timed out" message, the server is expected to re-call the check function
            } else if (line.includes("no matching peer")) {
                throw checkError`Nonexistant or inaccessible due to ACLs: "${line}"`;
            } else if (line.includes("is local Tailscale IP")) {
                throw checkError`Tailscale only works if used on other machines: "${line}"`;
            } else if (line !== "") {
                throw checkError`Unexpected output: "${line}"`;
            }
        }
    }
}

export { TailscalePing };
