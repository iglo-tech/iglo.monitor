/** The parts of the SQL Server driver that a monitor uses. The package has no types of its own. */
declare module "mssql" {
    import type { EventEmitter } from "node:events";

    export interface Config {
        port: number;
        connectionTimeout: number;
        requestTimeout: number;
        stream?: boolean;
        parseJSON?: boolean;
        /** Gets each connection as soon as the driver starts to open it. */
        beforeConnect?: (connection: { close: () => void }) => void;
        readonly options: {
            readonly encrypt?: boolean | string;
            readonly trustServerCertificate?: boolean;
            readonly multiSubnetFailover?: boolean;
            readonly useUTC?: boolean;
            readonly instanceName?: string;
        };
    }

    export class ConnectionPool extends EventEmitter {
        readonly config: Config;
        constructor(connectionString: string);
        connect(this: ConnectionPool): Promise<ConnectionPool>;
        request(): { query: (text: string) => Promise<{ readonly recordset?: ReadonlyArray<unknown> }> };
        close(): Promise<void>;
        close(callback: () => void): void;
    }

    const mssql: { ConnectionPool: typeof ConnectionPool };
    export default mssql;
}
