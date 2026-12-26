// @ts-nocheck

import { log, logSettings } from "@/server/logger";
import tls from "tls";
import { isIP } from "node:net";
import dayjs from "dayjs";
import crypto, { X509Certificate } from "node:crypto";
import dayjsPlugin_19 from "dayjs/plugin/utc";

dayjs.extend(dayjsPlugin_19);

// ssl-checker by @dyaa
//https://github.com/dyaa/ssl-checker/blob/master/src/index.ts

/**
 * Get number of days between two dates
 * @param {Date} validFrom Start date
 * @param {Date} validTo End date
 * @returns {number} Number of days
 */
const getDaysBetween = (validFrom, validTo) => Math.round(Math.abs(+validFrom - +validTo) / 8.64e7);

/**
 * Get days remaining from a time range
 * @param {Date} validFrom Start date
 * @param {Date} validTo End date
 * @returns {number} Number of days remaining
 */
export const getDaysRemaining = (validFrom, validTo) => {
    const daysRemaining = getDaysBetween(validFrom, validTo);
    if (new Date(validTo).getTime() < new Date().getTime()) {
        return -daysRemaining;
    }
    return daysRemaining;
};

/**
 * Fix certificate info for display
 * @param {object} info The chain obtained from getPeerCertificate()
 * @returns {object} An object representing certificate information
 * @throws The certificate chain length exceeded 500.
 */
const parseCertificateInfo = function (info) {
    let link = info;
    let i = 0;

    const existingList = {};

    while (link) {
        log.debug("cert", `[${i}] ${link.fingerprint}`);

        if (!link.valid_from || !link.valid_to) {
            break;
        }
        link.validTo = new Date(link.valid_to);
        link.validFor = link.subjectaltname?.replace(/DNS:|IP Address:/g, "").split(", ");
        link.daysRemaining = dayjs.utc(link.validTo).diff(dayjs.utc(), "day");

        existingList[link.fingerprint] = true;

        // Move up the chain until loop is encountered
        if (link.issuerCertificate == null) {
            link.certType = i === 0 ? "self-signed" : "root CA";
            break;
        } else if (link.issuerCertificate.fingerprint in existingList) {
            // a root CA certificate is typically "signed by itself"  (=> "self signed certificate") and thus the "issuerCertificate" is a reference to itself.
            log.debug("cert", `[Last] ${link.issuerCertificate.fingerprint}`);
            link.certType = i === 0 ? "self-signed" : "root CA";
            link.issuerCertificate = null;
            break;
        } else {
            link.certType = i === 0 ? "server" : "intermediate CA";
            link = link.issuerCertificate;
        }

        // Should be no use, but just in case.
        if (i > 500) {
            throw new Error("Dead loop occurred in parseCertificateInfo");
        }
        i++;
    }

    return info;
};

/**
 * Check if certificate is valid
 * @param {tls.TLSSocket} socket TLSSocket, which may or may not be connected
 * @returns {null | {valid: boolean, certInfo: object}} Object containing certificate information
 */
export function checkCertificate(socket) {
    let certInfoStartTime = dayjs().valueOf();

    // Return null if there is no socket
    if (socket === undefined || socket == null) {
        return null;
    }

    const info = socket.getPeerCertificate(true);
    const valid = socket.authorized || false;

    log.debug("cert", "Parsing Certificate Info");
    const parsedInfo = parseCertificateInfo(info);

    if (logSettings.printTimings) {
        log.debug("monitor", "Cert Info Query Time: " + (dayjs().valueOf() - certInfoStartTime) + "ms");
    }

    return {
        valid: valid,
        certInfo: parsedInfo,
    };
}

/**
 * Inspect TLS certificate chain for a hostname:port using a dedicated TLS socket.
 * Used by the Bun fetch HTTP path, which cannot attach cert data to the request.
 * @param {string} hostname Target host
 * @param {number} [port=443] Target port
 * @param {number} [timeoutMs=10000] Limit for the whole inspection
 * @param {object} [tunnel] Connection to the target through a proxy, used instead of a direct one
 * @param {AbortSignal} [signal] Ends the inspection
 * @returns {Promise<{valid: boolean, certInfo: object}|null>}
 */
export function inspectRemoteCertificate(hostname, port = 443, timeoutMs = 10000, tunnel?, signal?: AbortSignal) {
    return new Promise((resolve) => {
        if (!hostname || signal?.aborted) {
            tunnel?.destroy();
            resolve(null);
            return;
        }

        let settled = false;
        const finish = (value) => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(value);
        };

        const address = hostname.replace(/^\[|\]$/g, "");
        let socket;
        try {
            socket = tls.connect(
                {
                    ...(tunnel ? { socket: tunnel } : { port }),
                    host: address,
                    // An address must not be sent as the server name. The certificate is then checked for the host.
                    servername: isIP(address) ? "" : hostname,
                    rejectUnauthorized: false,
                },
                () => {
                    try {
                        finish(checkCertificate(socket));
                    } catch (error) {
                        log.debug("cert", `Certificate inspection failed for ${hostname}:${port}: ${error.message}`);
                        finish(null);
                    } finally {
                        socket.end();
                    }
                }
            );
        } catch (error) {
            log.debug("cert", `Certificate connect failed for ${hostname}:${port}: ${error.message}`);
            tunnel?.destroy();
            finish(null);
            return;
        }

        // Not `socket.setTimeout`: a site that keeps sending would keep the connection open after the inspection.
        const timer = setTimeout(() => {
            socket.destroy();
            finish(null);
        }, timeoutMs);
        const stop = () => {
            socket.destroy();
            finish(null);
        };
        signal?.addEventListener("abort", stop, { once: true });
        socket.on("error", (error) => {
            log.debug("cert", `Certificate socket error for ${hostname}:${port}: ${error.message}`);
            finish(null);
        });
        socket.on("close", () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", stop);
            finish(null);
        });
    });
}

/**
 * Checks if the certificate is valid for the provided hostname.
 * Defaults to true if feature `X509Certificate` is not available, or input is not valid.
 * @param {Buffer} certBuffer - The certificate buffer.
 * @param {string} hostname - The hostname to compare against.
 * @returns {boolean} True if the certificate is valid for the provided hostname, false otherwise.
 */
export function checkCertificateHostname(certBuffer, hostname) {
    if (!X509Certificate || !certBuffer || !hostname) {
        return true;
    }

    let certObject = new X509Certificate(certBuffer);
    return certObject.checkHost(hostname) !== undefined;
}

/**
 * Returns an array of SHA256 fingerprints for all known root certificates.
 * @returns {Set} A set of SHA256 fingerprints.
 */
export const rootCertificatesFingerprints = () => {
    let fingerprints = tls.rootCertificates.map((cert) => {
        let certLines = cert.split("\n");
        certLines.shift();
        certLines.pop();
        let certBody = certLines.join("");
        let buf = Buffer.from(certBody, "base64");

        const shasum = crypto.createHash("sha256");
        shasum.update(buf);

        return shasum
            .digest("hex")
            .toUpperCase()
            .replace(/(.{2})(?!$)/g, "$1:");
    });

    fingerprints.push(
        "6D:99:FB:26:5E:B1:C5:B3:74:47:65:FC:BC:64:8F:3C:D8:E1:BF:FA:FD:C4:C2:F9:9B:9D:47:CF:7F:F1:C2:4F"
    ); // ISRG X1 cross-signed with DST X3
    fingerprints.push(
        "8B:05:B6:8C:C6:59:E5:ED:0F:CB:38:F2:C9:42:FB:FD:20:0E:6F:2F:F9:F8:5D:63:C6:99:4E:F5:E0:B0:27:01"
    ); // ISRG X2 cross-signed with ISRG X1

    return new Set(fingerprints);
};

// For unit test, export functions
export const __test = process.env.TEST_BACKEND
    ? {
          parseCertificateInfo,
      }
    : undefined;
export const __getPrivateFunction = process.env.TEST_BACKEND
    ? (functionName) => {
          return __test[functionName];
      }
    : undefined;
