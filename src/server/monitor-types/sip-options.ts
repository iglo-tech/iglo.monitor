// @ts-nocheck

import { CheckError, checkError } from "@/server/connection-error";
import { MonitorType } from "@/server/monitor-types/monitor-type";
import { UP } from "@/constants";
import { runCommand } from "@/server/process-helper";

class SIPMonitorType extends MonitorType {
    name = "sip-options";
    supportsConditions = false;

    /**
     * Run the monitoring check on the given monitor
     * @param {Monitor} monitor Monitor to check
     * @param {Heartbeat} heartbeat Monitor heartbeat to update
     * @param {IgloMonitorServer} _server iglo.monitor server
     * @returns {Promise<void>}
     * @throws Will throw an error if the command execution encounters any error.
     */
    async check(monitor, heartbeat, _server) {
        let sipsakOutput = await this.runSipSak(monitor.hostname, monitor.port, (monitor.timeout ?? 20) * 1000);
        this.parseSipsakResponse(sipsakOutput, heartbeat);
    }

    /**
     * Runs Sipsak options ping
     * @param {string} hostname SIP server address to send options.
     * @param {number} port SIP server port
     * @param {number} timeout timeout of options reply
     * @returns {Promise<string>} A Promise that resolves to the output of the Sipsak options ping
     * @throws Will throw an error if the command execution encounters any error.
     */
    async runSipSak(hostname, port, timeout) {
        const { stdout, stderr } = await runCommand(
            "sipsak",
            ["-s", `sip:${hostname}:${port}`, "--from", `sip:sipsak@${hostname}`, "-v"],
            { timeout }
        );

        if (!stdout && stderr) {
            throw checkError`Error in output: ${stderr}`;
        }
        if (stdout) {
            return stdout;
        } else {
            throw new CheckError("No output from sipsak");
        }
    }

    /**
     * @param {string} res response to be parsed
     * @param {object} heartbeat heartbeat object to update
     * @returns {void} returns nothing
     */
    parseSipsakResponse(res: string, heartbeat) {
        let lines = res.split("\n");
        // The last status line is the final answer. A header may quote another one.
        const answer = lines.findLast((line: string) => line.startsWith("SIP/2.0 "));
        if (answer?.startsWith("SIP/2.0 200 ")) {
            heartbeat.status = UP;
            heartbeat.msg = answer;
            return;
        }
        if (answer) {
            throw checkError`${answer.trim()}`;
        }
        throw checkError`No SIP answer in the output of sipsak: ${res}`;
    }
}

export { SIPMonitorType };
