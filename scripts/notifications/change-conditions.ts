// Changes every condition and default of a rewritten provider, one at a time, and lists those that no recording notices.
// Usage: bun scripts/notifications/change-conditions.ts <type> ...
// It works on a copy of the working tree. Check each change in the list: can a stored setting reach the line? If so,
// record that setting in `contracts/providers.ts`. #117 deletes this script with the old providers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { $ } from "bun";
import ts from "typescript";

/** The first group notices most changes. The second one only runs for the others. */
const SUITES = [
    ["providers", "provider-replies", "provider-transports"],
    ["provider-messages", "provider-proxy"],
];
const PARALLEL = 3;
const TITLES = new Map([
    ["smtp", "SMTP"],
    ["Webpush", "Web push"],
    ["nostr", "Nostr"],
    ["apprise", "Apprise"],
]);

/** Code outside the provider that belongs to it. Its first provider stands for the others. */
const SHARED = new Map([
    ["discord", "server/notifications/webhook-embeds"],
    ["rocket.chat", "server/notifications/old-base-url"],
]);

interface Change {
    readonly id: number;
    readonly type: string;
    readonly place: string;
}

/** Puts a switch around every condition and default. `IGLO_CHANGE` turns one of them on. */
function withSwitches(source: string, type: string, changes: Array<Change>) {
    const tree = ts.createSourceFile("provider.ts", source, ts.ScriptTarget.Latest, true);
    const change = (node: ts.Expression, text: string, what: string) => {
        const id = changes.length + 1;
        const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        changes.push({ id, type, place: `${type}:${line} ${what}: ${node.getText().replaceAll(/\s+/g, " ")}` });
        return `(process.env.IGLO_CHANGE === "${id}" ? ${text} : (${print(node)}))`;
    };
    const force = (node: ts.Expression) => {
        const first = changes.length;
        const forcedTrue = change(node, "true", "always true");
        const id = changes.length + 1;
        changes.push({ id, type, place: changes[first].place.replace("always true", "always false") });
        return `(process.env.IGLO_CHANGE === "${id}" ? false : ${forcedTrue})`;
    };
    function replacement(node: ts.Node): string | undefined {
        if (ts.isConditionalExpression(node)) {
            return `${force(node.condition)} ? ${print(node.whenTrue)} : ${print(node.whenFalse)}`;
        }
        if (ts.isIfStatement(node)) {
            const otherwise = node.elseStatement ? ` else ${print(node.elseStatement)}` : "";
            return `if (${force(node.expression)}) ${print(node.thenStatement)}${otherwise}`;
        }
        if (ts.isBinaryExpression(node)) {
            switch (node.operatorToken.kind) {
                case ts.SyntaxKind.BarBarToken:
                case ts.SyntaxKind.QuestionQuestionToken: {
                    const sign = node.operatorToken.getText();
                    const left = change(node.left, "null", "ignored");
                    return `${left} ${sign} ${change(node.right, "undefined", "ignored")}`;
                }
                case ts.SyntaxKind.AmpersandAmpersandToken:
                    return `${change(node.left, "true", "always true")} && ${change(node.right, "true", "always true")}`;
                default:
                    return undefined;
            }
        }
        return undefined;
    }
    function print(node: ts.Node): string {
        const replaced = replacement(node);
        if (replaced !== undefined) {
            return replaced;
        }
        let text = "";
        let end = node.getStart();
        ts.forEachChild(node, (child) => {
            text += source.slice(end, child.getStart()) + print(child);
            end = child.getEnd();
        });
        return text + source.slice(end, node.getEnd());
    }
    return print(tree);
}

const types = process.argv.slice(2);
if (types.length === 0) {
    throw new Error("Name at least one provider");
}
const registry = fs.readFileSync("src/server/notification-provider-registry.ts", "utf8");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "change-conditions-"));
const print = (text: string) => process.stdout.write(`${text}\n`);

try {
    await $`git ls-files -z --cached --others --exclude-standard | tar -c --null -T - | tar -x -C ${directory}`;
    for (const shared of ["node_modules", "dist", "out"]) {
        fs.symlinkSync(path.resolve(shared), path.join(directory, shared));
    }
    // The harness gives the server a fixed environment.
    const harness = path.join(directory, "test/integration-test/contracts/harness.ts");
    const environment = 'NODE_ENV: "production",';
    fs.writeFileSync(
        harness,
        fs.readFileSync(harness, "utf8").replace(environment, `${environment} IGLO_CHANGE: process.env.IGLO_CHANGE,`)
    );
    const changes: Array<Change> = [];
    for (const type of types) {
        const loader = `(?:"${RegExp.escape(type)}"|${RegExp.escape(type)}): \\(\\) => import\\("@/(server/notifications/providers/[^"]+)"\\)`;
        const module = registry.match(new RegExp(loader))?.[1];
        if (module === undefined) {
            throw new Error(`${type} is not a rewritten provider`);
        }
        for (const name of [module, SHARED.get(type) ?? []].flat()) {
            const file = path.join(directory, "src", `${name}.ts`);
            fs.writeFileSync(file, withSwitches(fs.readFileSync(file, "utf8"), type, changes));
        }
    }

    /** Whether a test of the provider fails with this change. */
    const isNoticed = async (type: string, id: string, suites: Array<string>) => {
        const pattern = `(^|[ :])${RegExp.escape(TITLES.get(type) ?? type)}([/ ]|$)|gets the requests of every`;
        const files = suites.map((suite) => `./test/integration-test/contracts/${suite}.test.ts`);
        const run = await $`CI=true IGLO_CHANGE=${id} bun test --bail --parallel ${files} -t ${pattern}`
            .cwd(directory)
            .nothrow()
            .quiet();
        const output = run.stdout.toString() + run.stderr.toString();
        if (!/^Ran [1-9]/m.test(output)) {
            throw new Error(`No test ran: ${output.slice(-500)}`);
        }
        return run.exitCode !== 0;
    };

    for (const type of types) {
        if (await isNoticed(type, "none", SUITES.flat())) {
            throw new Error(`The recordings of ${type} already fail without a change`);
        }
    }
    const queue = [...changes];
    const unnoticed: Array<Change> = [];
    const work = async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
            const { type, id } = next;
            const [most, others] = SUITES;
            if (!(await isNoticed(type, String(id), most)) && !(await isNoticed(type, String(id), others))) {
                unnoticed.push(next);
            }
        }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
    if (changes.length > 0 && unnoticed.length === changes.length) {
        throw new Error("No change was noticed, so they probably did not reach the server");
    }
    for (const { place } of unnoticed.sort((a, b) => a.id - b.id)) {
        print(place);
    }
    print(`${changes.length} changes, ${unnoticed.length} not noticed`);
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
