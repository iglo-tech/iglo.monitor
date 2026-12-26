import { expect, test } from "bun:test";
import { grpcTarget } from "@/../test/grpc-target";
import { asClass } from "@/../test/prepared-checks";
import { UP } from "@/constants";
import { grpcKeywordCheck } from "@/server/monitor-types/grpc";

// The contracts have the rest: the keyword, long answers, and servers that fail, cancel or do not answer.

const ok = Buffer.from([0x0a, 2, 0x6f, 0x6b]);

test.each([
    ["packed numbers in proto3", 'syntax = "proto3";', "repeated int32 ids = 1;", { ids: [1, 2] }, "0a020102"],
    ["unpacked numbers in proto2", 'syntax = "proto2";', "repeated int32 ids = 1;", { ids: [1, 2] }, "08010802"],
    ["a missing required field", "", "required int32 id = 1;", {}, "0800"],
    ["a group", "", "optional group G = 1 { optional string a = 2; }", { g: { a: "x" } }, "0b1201780c"],
])("a request has %s", async (_name, syntax, field, body, expected) => {
    const requests: Array<string> = [];
    using target = await grpcTarget("/raw.Raw/Send", (request, reply) => {
        requests.push(request.toString("hex"));
        reply(null, ok);
    });
    const optional = syntax.includes("3") ? "" : "optional";
    const beat = {};
    await asClass(grpcKeywordCheck).check(
        {
            grpcUrl: `127.0.0.1:${target.port}`,
            // The type of the unused message is unknown, as when a file imports another one.
            grpcProtobuf: `${syntax} package raw; message Request { ${field} }
                message Unused { ${optional} other.Unknown value = 1; }
                message Reply { ${optional} string text = 1; }
                service Raw { rpc Send (Request) returns (Reply); }`,
            grpcServiceName: "raw.Raw",
            grpcMethod: "send",
            grpcBody: JSON.stringify(body),
            keyword: "ok",
        },
        beat
    );
    expect(requests).toEqual([expected]);
    expect(beat).toMatchObject({ status: UP, msg: '{"text":"ok"}, keyword [ok] is found' });
});

test.each([false, true])(
    "a connection that drops during the call is down, with invert_keyword %p",
    async (inverted) => {
        using target = await grpcTarget("/raw.Raw/Send", () => target.stop());
        const beat = {};
        const check = asClass(grpcKeywordCheck).check(
            {
                grpcUrl: `127.0.0.1:${target.port}`,
                grpcProtobuf: `syntax = "proto3"; package raw; message Text { string text = 1; }
                service Raw { rpc Send (Text) returns (Text); }`,
                grpcServiceName: "raw.Raw",
                grpcMethod: "send",
                grpcBody: "{}",
                keyword: "ok",
                invertKeyword: inverted,
                timeout: 5,
            },
            beat
        );
        await expect(check).rejects.toThrow();
        expect(beat).toEqual({});
    }
);
