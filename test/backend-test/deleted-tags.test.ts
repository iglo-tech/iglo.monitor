import { expect, test } from "bun:test";
import { splitDeletedTags } from "@/util/deleted-tags";

test("only a chosen tag that was stored and is no longer there counts as deleted", () => {
    const created = { id: null, name: "created by the save" };
    const stored = { id: 1, name: "stored" };
    const chosen = [created, stored, { id: 2, name: "gone", value: "a" }, { id: 2, name: "gone", value: "b" }];
    expect(splitDeletedTags(chosen, [{ id: 1 }])).toEqual({ kept: [created, stored], goneNames: ["gone"] });
    expect(splitDeletedTags([created], [])).toEqual({ kept: [created], goneNames: [] });
});
