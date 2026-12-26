/** What the monitor uses of the library, which ships no types. */
declare module "net-snmp" {
    export interface Varbind {
        readonly type: number;
        readonly value: unknown;
    }

    export interface Session {
        on(event: "error", listener: (error: unknown) => void): void;
        get(oids: ReadonlyArray<string>, callback: (error: unknown, varbinds: ReadonlyArray<Varbind>) => void): void;
        cancelRequests(error: Error): void;
        close(): void;
    }

    export interface Options {
        readonly port: unknown;
        readonly retries: number;
        readonly timeout: number;
        readonly version: number | undefined;
    }

    const snmp: {
        createSession(target: unknown, community: string | undefined, options: Options): Session;
        createV3Session(target: unknown, user: { name: unknown; level: number }, options: Options): Session;
        readonly Version: Readonly<Record<string, number | undefined>>;
        readonly SecurityLevel: { readonly noAuthNoPriv: number };
        readonly ObjectType: Readonly<Record<number, string>> & {
            readonly NoSuchInstance: number;
            readonly OctetString: number;
        };
    };
    export default snmp;
}
