/** The part of the untyped `radius` package that the monitor and its tests use. */
declare module "radius" {
    type Packet = {
        code: string;
        identifier: number;
        attributes: { [name: string]: string | undefined };
        raw_attributes: Array<[number, Buffer]>;
    };
    const radius: {
        load_dictionaries: () => void;
        _load_dictionary: (content: string) => void;
        encode: (args: {
            code: string;
            secret: string;
            attributes: { [name: string]: string };
            add_message_authenticator: boolean;
        }) => Buffer;
        decode: (args: { packet: Buffer; secret: string }) => Packet;
        encode_response: (args: { packet: Packet; code: string; secret: string }) => Buffer;
    };
    export default radius;
}

declare module "radius/dictionaries/dictionary.rfc2865" {
    const content: string;
    export default content;
}
