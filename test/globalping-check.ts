import * as Effect from "effect/Effect";
import { noCertificates } from "@/../test/certificates";
import type { CertificateObserver } from "@/server/certificate-observer";
import { prepareCheck } from "@/server/monitor-types/check";
import { makeGlobalpingCheck } from "@/server/monitor-types/globalping";
import { Sqlite } from "@/server/services/sqlite";

type Store = Parameters<typeof Sqlite.layerFromStore>[0];

const refuse = () => Promise.reject(new Error("This check has no database"));
const noStore: Store = { exec: refuse, getAll: refuse, transact: refuse };

/** The check of a server with this token, database and observer. */
export const globalpingCheck = ({
    token = null,
    store = noStore,
    certificates = noCertificates,
}: { token?: string | null; store?: Store; certificates?: CertificateObserver } = {}) =>
    prepareCheck(
        Effect.runSync(
            makeGlobalpingCheck({
                settings: { get: async () => token },
                certificates,
                getUserAgent: () => "test-agent/1.0",
            }).pipe(Effect.provide(Sqlite.layerFromStore(store)))
        )
    );

const stored = {
    id: 1,
    name: "Shop",
    subtype: "http",
    hostname: "shop.test",
    url: "https://shop.test/",
    port: null,
    location: "world",
    protocol: null,
    ip_family: null,
    ping_count: 1,
    method: "GET",
    headers: null,
    cache_bust: false,
    ignore_tls: false,
    expiry_notification: true,
    accepted_statuscodes_json: '["200-299"]',
    keyword: null,
    invert_keyword: false,
    json_path: null,
    json_path_operator: null,
    expected_value: null,
    dns_resolve_server: null,
    dns_resolve_type: "A",
    dns_last_result: null,
    auth_method: null,
    basic_auth_user: null,
    basic_auth_pass: null,
    bearer_token: null,
    oauth_token_url: null,
    oauth_client_id: null,
    oauth_client_secret: null,
    oauth_scopes: null,
    oauth_audience: null,
    oauth_auth_method: null,
    // Of another type, as after a change of the type.
    mqtt_password: null,
    timeout: 5,
};

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- A database can hold anything in the columns of a monitor.
export type GlobalpingValues = { readonly [Column in keyof typeof stored]?: unknown };

/** A stored monitor. */
export const globalpingMonitor = (values: GlobalpingValues) => ({ ...stored, ...values });
