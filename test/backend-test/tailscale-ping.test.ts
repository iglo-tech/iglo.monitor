import { expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import { UP } from "@/constants";
// oxlint-disable-next-line import/no-namespace -- spyOn replaces a function of the module.
import * as command from "@/server/command";
import { prepareCheck } from "@/server/monitor-types/check";
import { tailscalePingCheck } from "@/server/monitor-types/tailscale-ping";

test.each([
    ["pong from peer (100.64.0.1) via DERP(fra) in 12ms", { status: UP, msg: "OK", ping: 12 }],
    ["pong from peer (100.64.0.1)", { status: UP, msg: "OK", ping: null }],
])("a pong is up, with the time if it says one: %s", async (stdout, expected) => {
    using _ = spyOn(command, "runCommand").mockReturnValue(Effect.succeed({ code: 0, stdout, stderr: "" }));
    const check = prepareCheck(tailscalePingCheck)({ hostname: "peer", timeout: 1 });
    expect(await Effect.runPromise(check)).toEqual(expected);
});
