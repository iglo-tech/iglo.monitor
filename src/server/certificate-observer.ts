import type * as Effect from "effect/Effect";
import { MonitorCertificates } from "@/server/services/monitor-certificates";
import type { SeenCertificate } from "@/server/services/monitor-certificates";

export interface CertificateMonitor {
    readonly id: number | string;
    readonly name: string;
    readonly url?: string | null;
    getIgnoreTls(): boolean;
    isEnabledExpiryNotification(): boolean;
}

/** The part of the runtime of the server that knows the certificates. */
type Runtime = { runPromise<A, E>(effect: Effect.Effect<A, E, MonitorCertificates>): Promise<A> };

/** The certificates for code that still works with models and promises. */
export interface CertificateObserver {
    /** See `MonitorCertificates.observe`. */
    observe(monitor: CertificateMonitor, info: SeenCertificate["info"]): Promise<void>;
}

export const makeCertificateObserver = (runtime: Runtime): CertificateObserver => ({
    observe: (monitor, info) =>
        runtime.runPromise(
            MonitorCertificates.use((certificates) =>
                certificates.observe({
                    monitorID: Number(monitor.id),
                    monitorName: monitor.name,
                    address: monitor.url,
                    info,
                    wantsNotices: !monitor.getIgnoreTls() && monitor.isEnabledExpiryNotification(),
                })
            )
        ),
});

/** Once the signal has aborted, what a check still reads is neither stored nor announced. */
export const observeUntil = (certificates: CertificateObserver, signal?: AbortSignal): CertificateObserver => ({
    observe: (monitor, info) => (signal?.aborted ? Promise.resolve() : certificates.observe(monitor, info)),
});
