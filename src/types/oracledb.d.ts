/** The parts of the Oracle driver that a monitor uses. The package has no types of its own. */
declare module "oracledb" {
    export interface Connection {
        /** Milliseconds for each round trip. */
        callTimeout: number;
        execute(
            query: string,
            values: ReadonlyArray<unknown>,
            options: { outFormat: number }
        ): Promise<{ readonly rows?: ReadonlyArray<unknown>; readonly rowsAffected?: number }>;
        close(): Promise<void>;
        /** Not documented. It is gone once the connection is closed. */
        readonly _impl?: { readonly nscon?: { disconnect: (type: number) => void } };
    }

    const oracledb: {
        readonly OUT_FORMAT_OBJECT: number;
        getConnection(options: {
            connectString?: string;
            user?: string;
            password?: string;
            /** Seconds. */
            connectTimeout: number;
        }): Promise<Connection>;
    };
    export default oracledb;
}
