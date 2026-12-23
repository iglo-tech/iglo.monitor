// @ts-nocheck

import { checkError } from "@/server/connection-error";
import { MonitorType } from "@/server/monitor-types/monitor-type";
import { UP } from "@/constants";
import { readableError } from "@/server/readable-error";
import nodemailer from "nodemailer";

class SMTPMonitorType extends MonitorType {
    name = "smtp";

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, _server) {
        const timeout = (monitor.timeout ?? 20) * 1000;
        const phaseTimeout = Math.max(1, timeout / 2);
        let options = {
            port: monitor.port || 25,
            host: monitor.hostname,
            secure: monitor.smtpSecurity === "secure", // use SMTPS (not STARTTLS)
            ignoreTLS: monitor.smtpSecurity === "nostarttls", // don't use STARTTLS even if it's available
            requireTLS: monitor.smtpSecurity === "starttls", // use STARTTLS or fail
            // Covers the DNS lookup, connecting, the greeting and STARTTLS together.
            connectionTimeout: timeout,
            greetingTimeout: phaseTimeout,
            socketTimeout: phaseTimeout,
        };
        let transporter = nodemailer.createTransport(options);
        try {
            await transporter.verify();

            heartbeat.status = UP;
            heartbeat.msg = "SMTP connection verifies successfully";
        } catch (e) {
            const reason = readableError(e);
            throw checkError`SMTP connection doesn't verify: ${reason.name}: ${reason}`;
        } finally {
            transporter.close();
        }
    }
}

export { SMTPMonitorType };
