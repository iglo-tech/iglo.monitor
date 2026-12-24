// @ts-nocheck

import { CheckError } from "@/server/connection-error";
import httpClient from "@/server/http-client";
import { axiosAbortSignal } from "@/server/http-utils";
import { fsExists } from "@/server/shared-helpers";
import fs from "fs";
import path from "path";
import { dockerURL } from "@/util/docker-url";

const fsAsync = fs.promises;

class DockerHost {
    static readonly CertificateFileNameCA = "ca.pem";
    static readonly CertificateFileNameCert = "cert.pem";
    static readonly CertificateFileNameKey = "key.pem";

    /**
     * Fetches the amount of containers on the Docker host
     * @param {object} dockerHost Docker host to check for
     * @param {string} dockerTlsDir Directory with one directory of certificates per host
     * @returns {Promise<number>} Total amount of containers on the host
     */
    static async testDockerHost(dockerHost, dockerTlsDir: string) {
        const options = {
            url: "/containers/json?all=true",
            timeout: 5000,
            headers: {
                Accept: "*/*",
            },
            signal: axiosAbortSignal(6000),
        };

        if (dockerHost.dockerType === "socket") {
            options.socketPath = dockerHost.dockerDaemon;
            options.url = "http://localhost" + options.url;
        } else if (dockerHost.dockerType === "tcp") {
            options.baseURL = dockerURL(dockerHost.dockerDaemon);
            options.tls = await DockerHost.getHttpsAgentOptions(dockerHost.dockerType, options.baseURL, dockerTlsDir);
        }

        try {
            let res = await httpClient.request(options);

            if (Array.isArray(res.data)) {
                if (res.data.length > 1) {
                    if ("ImageID" in res.data[0]) {
                        return res.data.length;
                    } else {
                        throw new CheckError("Invalid Docker response, is it Docker really a daemon?");
                    }
                } else {
                    return res.data.length;
                }
            } else {
                throw new CheckError("Invalid Docker response, is it Docker really a daemon?");
            }
        } catch (e) {
            if (httpClient.isCancel(e)) {
                throw new CheckError("Connection to Docker daemon timed out.");
            } else {
                throw e;
            }
        }
    }

    /**
     * Returns HTTPS agent options with client side TLS parameters if certificate files
     * for the given host are available under a predefined directory path.
     *
     * Certificates are looked for in 'docker-tls/' in the data directory. If it has a directory named like the
     * host (for 'https://example.com:2376' that is 'docker-tls/example.com/') with the files 'ca.pem', 'key.pem'
     * and 'cert.pem', all three are used.
     * @param {string} dockerType i.e. "tcp" or "socket"
     * @param {string} url The docker host URL, with http:// instead of tcp://
     * @param {string} dockerTlsDir Directory with one directory of certificates per host
     * @returns {Promise<object>} HTTP agent options
     */
    static async getHttpsAgentOptions(dockerType, url, dockerTlsDir: string) {
        let baseOptions = {
            maxCachedSessions: 0,
            rejectUnauthorized: true,
        };
        let certOptions = {};

        const address = URL.parse(url);
        if (!address) {
            throw new CheckError("The address of the Docker host is not valid");
        }
        const dirName = address.hostname;

        let caPath = path.join(dockerTlsDir, dirName, DockerHost.CertificateFileNameCA);
        let certPath = path.join(dockerTlsDir, dirName, DockerHost.CertificateFileNameCert);
        let keyPath = path.join(dockerTlsDir, dirName, DockerHost.CertificateFileNameKey);

        if (
            dockerType === "tcp" &&
            (await fsExists(caPath)) &&
            (await fsExists(certPath)) &&
            (await fsExists(keyPath))
        ) {
            let ca = await fsAsync.readFile(caPath);
            let key = await fsAsync.readFile(keyPath);
            let cert = await fsAsync.readFile(certPath);
            certOptions = {
                ca,
                key,
                cert,
            };
        }

        return {
            ...baseOptions,
            ...certOptions,
        };
    }
}

export { DockerHost };
