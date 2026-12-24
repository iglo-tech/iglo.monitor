import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { MysqlMonitorType } from "@/server/monitor-types/mysql";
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
    const failure: unknown = await new MysqlMonitorType()
        .check({ databaseConnectionString, timeout: 2 }, {}, {})
        .catch((error_: unknown) => error_);
    spies.forEach((spy) => spy.mockRestore());
    expect(failure).toBeInstanceOf(Error);
    return printed.join("\n");
}

test("the client does not print the names of unknown options of a doubtful address", async () => {
    const printed = await printedBy("mysql://me:Walrus@127.0.0.1:1/x?Quokka99=1&charset=utf8mb4&y=a@b");
    expect(printed).toContain("has 2 options that the MySQL client does not know");
    expect(printed).not.toMatch(/Quokka99|Walrus|Ignoring/i);
});

test("the client names an unknown option of any other address", async () => {
    expect(await printedBy("mysql://me:Walrus@127.0.0.1:1/x?unknownOption=1")).toContain("unknownOption");
});
