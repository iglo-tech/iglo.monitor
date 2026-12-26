/** The parts of the PostgreSQL driver that a monitor uses. The package has no types of its own. */
declare module "pg" {
    import type { EventEmitter } from "node:events";
    import type { Socket } from "node:net";
    import type { ConnectionOptions } from "pg-connection-string";

    interface ClientConfig extends Omit<ConnectionOptions, "ssl"> {
        ssl?: boolean | object;
        connectionTimeoutMillis: number;
        query_timeout: number;
    }

    class Client extends EventEmitter {
        /** Not documented. The driver replaces the stream when it starts TLS. */
        readonly connection: { readonly stream: Socket };
        constructor(config: ClientConfig);
        connect(): Promise<void>;
        query(query: { text: string; query_timeout: number }): Promise<{ readonly rowCount: number | null }>;
        end(): Promise<void>;
    }

    const pg: { Client: typeof Client };
    export default pg;
}
