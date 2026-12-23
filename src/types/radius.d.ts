/** The part of the untyped `radius` package that the monitor tests use. */
declare module "radius" {
    type Packet = { code: string; identifier: number; attributes: { [name: string]: string | undefined } };
    const radius: {
        decode: (args: { packet: Buffer; secret: string }) => Packet;
        encode_response: (args: { packet: Packet; code: string; secret: string }) => Buffer;
    };
    export default radius;
}
