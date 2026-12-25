import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { makeCertificateObserver } from "@/server/certificate-observer";
import type { CertificateObserver } from "@/server/certificate-observer";
import { CertificateRepository } from "@/server/repositories/certificates";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import { layerLogging } from "@/server/services/logging";
import { MonitorCertificates } from "@/server/services/monitor-certificates";
import type { Certificate } from "@/server/services/monitor-certificates";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

type Deliver = Parameters<typeof MonitorCertificates.layerFromLegacy>[0]["deliver"];

/** The certificates of a server without its runtime. `roots` are the fingerprints of the known roots. */
export function makeCertificates(store: SQLiteStore, deliver: Deliver, roots: ReadonlyArray<string> = []) {
    const layer = MonitorCertificates.layerFromLegacy({ deliver, rootFingerprints: async () => new Set(roots) }).pipe(
        Layer.provide([CertificateRepository.layer, NotificationLinkRepository.layer, SettingsStore.layer]),
        Layer.provide(Sqlite.layerFromStore(store)),
        Layer.provideMerge(layerLogging)
    );
    const runtime = ManagedRuntime.make(layer);
    return { ...makeCertificateObserver(runtime), dispose: () => runtime.dispose() };
}

export const certificate = (values: Partial<Certificate> = {}): Certificate => ({
    subject: { CN: "shop.test" },
    certType: "server",
    daysRemaining: 5,
    fingerprint256: "AA",
    ...values,
});

/** For a check that does not look at its certificate. */
export const noCertificates: CertificateObserver = { observe: async () => {} };
