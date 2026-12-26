/** The part of the untyped `dns2` package that the browser tests and the DNS server for development use. */
declare module "dns2" {
    import type { RemoteInfo } from "node:dgram";
    import type { AddressInfo } from "node:net";

    interface Question {
        name: string;
        type: number;
        class: number;
    }
    /** `type` decides which other fields the answer needs, such as `ns` or `address`. */
    interface Answer extends Question {
        ttl: number;
        [field: string]: string | number;
    }
    interface Packet {
        questions: Array<Question>;
        answers: Array<Answer>;
    }
    type Handler = (request: Packet, send: (response: Packet) => Promise<Buffer>, client: RemoteInfo) => void;
    interface Server {
        on(event: "request", handler: Handler): void;
        on(event: "listening" | "close", handler: () => void): void;
        once(event: "listening" | "close", handler: () => void): void;
        addresses: () => { udp: AddressInfo };
        listen: (options: {
            udp: number | { port: number; address: string; type: "udp4" };
        }) => Promise<{ udp: AddressInfo }>;
        close: () => Promise<void>;
    }
    const dns2: {
        createServer: (options: { udp: true; handle?: Handler }) => Server;
        Packet: {
            createResponseFromRequest: (request: Packet) => Packet;
            TYPE: { [name: string]: number };
            CLASS: { [name: string]: number };
        };
    };
    export default dns2;
}
