import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { asClass } from "@/../test/prepared-checks";
import { mysqlCheck } from "@/server/monitor-types/mysql";
import { MYSQL_OPTIONS } from "@/server/monitor-types/mysql-options";

test("the known options are the ones of the installed client", () => {
    const client = path.dirname(Bun.resolveSync("mysql2/package.json", process.cwd()));
    const source = fs.readFileSync(path.join(client, "lib/connection_config.js"), "utf8");
    const [, options = ""] = /const validOptions = \{([^]*?)\n\};/.exec(source) ?? [];
    const names = Array.from(options.matchAll(/^\s*(\w+): 1,/gm), ([, name]) => name);

    expect([...MYSQL_OPTIONS].sort()).toEqual(names.sort());
});

async function printedBy(databaseConnectionString: string) {
    const printed: Array<string> = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
        spyOn(console, level).mockImplementation((...items: Array<unknown>) => {
            printed.push(items.map((item) => Bun.inspect(item)).join(" "));
        })
    );
    const failure: unknown = await asClass(mysqlCheck)
        .check({ databaseConnectionString, timeout: 2 }, {}, {})
        .catch((error_: unknown) => error_);
    spies.forEach((spy) => spy.mockRestore());
    expect(failure).toBeInstanceOf(Error);
    return printed.join("\n");
}

test.each([
    ["mysql://me:Walrus@127.0.0.1:1/x?Quokka99=1&charset=utf8mb4&y=a@b", 2],
    ["mysql://me@127.0.0.1:1/x?password1=Walrus&Quokka99", 1],
    ["mysql://me@127.0.0.1:1/x?note=Walrus&Quokka99=1", 2],
    ["mysql://me@127.0.0.1:1/x?charset=utf8mb4&unknownOption=1", 1],
])("only the number of unknown options is printed %#", async (address, count) => {
    const printed = await printedBy(address);
    expect(printed).toContain(`that the MySQL client does not know: ${count}.`);
    expect(printed).not.toMatch(/Quokka99|Walrus|unknownOption|Ignoring|Capital/i);
});

test("a known option in other capitals is named", async () => {
    const printed = await printedBy("mysql://me@127.0.0.1:1/x?SSL=Walrus&Quokka99&connecttimeout=1");
    expect(printed).toContain("does not know: 3. Capital letters matter in: connectTimeout, ssl.");
    expect(printed).not.toMatch(/Quokka99|Walrus|Ignoring/i);
});
