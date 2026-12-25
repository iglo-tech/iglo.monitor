import { expect, test } from "bun:test";
import { limitedAddress } from "@/server/client-address";

const network = "2001:db8:1:2::/64";

test.each([
    ["2001:db8:1:2::1", network],
    ["2001:DB8:1:2:ffff:ffff:ffff:ffff", network],
    ["2001:0db8:0001:0002:0000:0000:0000:0001", network],
    ["2001:db8:1:3::1", "2001:db8:1:3::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["203.0.113.7", "203.0.113.7"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["::FFFF:cb00:7107", "203.0.113.7"],
    ["unknown", "unknown"],
    ["", ""],
])("the limit counts %p by %p", (address, expected) => {
    expect(limitedAddress(address)).toBe(expected);
});
