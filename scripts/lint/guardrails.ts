/**
 * The oxlint rules for the AGENTS.md conventions that no preset rule expresses. oxlint.config.ts
 * decides which files each rule covers. See docs/lint.md.
 */
import path from "node:path";

/** The parts of the ESTree nodes that these rules read. */
interface Node {
    type: string;
    parent: Node | null;
    name?: string;
    value?: unknown;
    kind?: string;
    async?: boolean;
    static?: boolean;
    readonly?: boolean;
    declare?: boolean;
    computed?: boolean;
    body?: Node | Array<Node>;
    source?: Node | null;
    argument?: Node;
    arguments?: Array<Node>;
    callee?: Node;
    object?: Node;
    property?: Node;
    meta?: Node;
    key?: Node;
    id?: Node;
    init?: Node | null;
    left?: Node;
    expression?: Node;
    expressions?: Array<Node>;
    quasis?: Array<{ value: { cooked: string | null } }>;
    elements?: Array<Node>;
    properties?: Array<Node>;
    attributes?: Array<Node>;
    specifiers?: Array<Node>;
    declarations?: Array<Node>;
    declaration?: Node | null;
    local?: Node;
    imported?: Node;
    moduleReference?: Node;
}

interface Context {
    filename: string;
    report(problem: { node: Node; message: string }): void;
}

type Visitor = Record<string, (node: Node) => void>;

interface Rule {
    create(context: Context): Visitor;
}

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && "type" in value;

const SOURCE_ROOT = path.resolve(import.meta.dirname, "../../src");

function nameOf(node: unknown) {
    if (!isNode(node)) {
        return undefined;
    }
    if (node.type === "Identifier" || node.type === "PrivateIdentifier") {
        return node.name;
    }
    return typeof node.value === "string" ? node.value : undefined;
}

/** The leading text of a module specifier, also when the rest is computed. */
function specifier(node: Node | null | undefined): string | undefined {
    if (node?.type === "TemplateLiteral") {
        return node.quasis?.[0]?.value.cooked ?? undefined;
    }
    if (node?.type === "BinaryExpression") {
        return specifier(node.left);
    }
    return typeof node?.value === "string" ? node.value : undefined;
}

const isRelative = (value: string) => /^\.\.?(?:\/|$)/.test(value);

function unwrap(node: Node | null | undefined): Node | null | undefined {
    return node &&
        ["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(
            node.type
        )
        ? unwrap(node.expression)
        : node;
}

/** JSON next to the importer, imported as JSON, is a documented exception. */
function isNearbyJson(node: Node, value: string) {
    return (
        /^\.\/[^/]+\.json$/.test(value) &&
        !!node.attributes?.some((attribute) => nameOf(attribute.key) === "type" && nameOf(attribute.value) === "json")
    );
}

const noRelativeSourceImport: Rule = {
    create(context) {
        const check = (source: Node | null | undefined, declaration?: Node) => {
            const value = specifier(source);
            if (
                !source ||
                value === undefined ||
                !isRelative(value) ||
                (declaration && isNearbyJson(declaration, value))
            ) {
                return;
            }
            const target = path.resolve(path.dirname(context.filename), value);
            // Outside src/ there is no alias, so a relative import is the only practical spelling.
            if (target === SOURCE_ROOT || target.startsWith(SOURCE_ROOT + path.sep)) {
                context.report({ node: source, message: `Import '${value}' through the '@/' alias.` });
            }
        };
        const declared = (node: Node) => check(node.source, node);
        return {
            ImportDeclaration: declared,
            ExportNamedDeclaration: declared,
            ExportAllDeclaration: declared,
            ImportExpression: (node) => check(node.source),
            TSImportType: (node) => check(node.source),
            TSExternalModuleReference: (node) => check(node.expression),
            CallExpression(node) {
                const callee = node.callee;
                const member = callee?.type === "MemberExpression" ? nameOf(callee.property) : undefined;
                const object = callee?.object;
                if (
                    nameOf(callee) === "require" ||
                    (member === "resolve" && (nameOf(object) === "require" || object?.type === "MetaProperty")) ||
                    (member === "module" && nameOf(object) === "mock")
                ) {
                    check(node.arguments?.[0]);
                }
            },
        };
    },
};

const noReexport: Rule = {
    create(context) {
        const message = "Do not re-export. Import from the module that owns the symbol.";
        return {
            "Program:exit"(program) {
                const statements = Array.isArray(program.body) ? program.body : [];
                const imported = new Set(
                    statements
                        .filter(
                            (node) => node.type === "ImportDeclaration" || node.type === "TSImportEqualsDeclaration"
                        )
                        .flatMap((node) => node.specifiers?.map((item) => item.local?.name) ?? [node.id?.name])
                );
                const isImport = (node: Node | null | undefined) => {
                    const value = unwrap(node);
                    return value?.type === "Identifier" && imported.has(value.name);
                };
                for (const node of statements) {
                    const declaration = node.declaration;
                    const reexports =
                        node.type === "ExportAllDeclaration" ||
                        (node.type === "ExportNamedDeclaration" &&
                            (!!node.source ||
                                !!node.specifiers?.some((item) => isImport(item.local)) ||
                                !!declaration?.declarations?.some((item) => isImport(item.init)))) ||
                        (node.type === "ExportDefaultDeclaration" && isImport(declaration)) ||
                        (node.type === "TSExportAssignment" && isImport(node.expression));
                    if (reexports) {
                        context.report({ node, message });
                    }
                }
            },
        };
    },
};

/** Built-ins that hold a constant when constructed with their contents. */
const COLLECTIONS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);
const VALUES = new Set(["Date", "RegExp", "TextDecoder", "TextEncoder", "URL"]);

/** Whether a value kept for the life of the process is there to be changed. */
function isMutableInstance(init: Node | null | undefined) {
    const value = unwrap(init);
    if (value?.type === "ArrayExpression") {
        return value.elements?.length === 0;
    }
    if (value?.type === "ObjectExpression") {
        return value.properties?.length === 0;
    }
    if (value?.type !== "NewExpression" || nameOf(value.callee?.object) === "Intl") {
        return false;
    }
    const constructor = nameOf(value.callee) ?? "";
    if (COLLECTIONS.has(constructor)) {
        return !value.arguments?.length;
    }
    return !VALUES.has(constructor) && !constructor.endsWith("Error");
}

function isAtModuleLevel(node: Node) {
    let parent = node.parent;
    while (parent) {
        if (/Function|^Class|^StaticBlock|^TSModuleDeclaration|^TSGlobalDeclaration/.test(parent.type)) {
            return false;
        }
        parent = parent.parent;
    }
    return true;
}

const noGlobalState: Rule = {
    create(context) {
        const report = (node: Node, what: string) =>
            context.report({
                node,
                message: `${what} is process-global state. Give it an owner (an instance or an Effect service).`,
            });
        const staticField = (node: Node) => {
            if (
                node.static &&
                !node.declare &&
                (!node.readonly || (isNode(node.value) && isMutableInstance(node.value)))
            ) {
                report(node, "A mutable static class field");
            }
        };
        return {
            VariableDeclaration(node) {
                const parent = node.parent?.type ?? "";
                if (node.declare || parent.startsWith("For") || !isAtModuleLevel(node)) {
                    return;
                }
                if (node.kind !== "const") {
                    report(node, `A module-level '${node.kind}'`);
                } else if (node.declarations?.some((item) => isMutableInstance(item.init))) {
                    report(node, "A module-level instance or empty collection");
                }
            },
            ExportDefaultDeclaration(node) {
                if (isMutableInstance(node.declaration)) {
                    report(node, "An exported instance or empty collection");
                }
            },
            PropertyDefinition: staticField,
            AccessorProperty: staticField,
            AssignmentExpression(node) {
                const object = node.left?.object;
                if (["global", "globalThis"].includes(nameOf(object) ?? "")) {
                    report(node, "A property set on the global object");
                }
            },
        };
    },
};

/** `Effect.tryPromise` and `Effect.promise` are where Promise code enters Effect. */
function isPromiseBoundary(node: Node) {
    let argument = node;
    if (argument.parent?.type === "Property" && nameOf(argument.parent.key) === "try" && argument.parent.parent) {
        argument = argument.parent.parent;
    }
    const callee = argument.parent?.type === "CallExpression" ? argument.parent.callee : undefined;
    return nameOf(callee?.object) === "Effect" && ["promise", "tryPromise"].includes(nameOf(callee?.property) ?? "");
}

const noRawAsync: Rule = {
    create(context) {
        const report = (node: Node, what: string) =>
            context.report({
                node,
                message: `${what} in a rewritten directory. Return an Effect, and wrap Promise APIs in Effect.tryPromise.`,
            });
        const func = (node: Node) => {
            if (node.async && !isPromiseBoundary(node)) {
                report(node, "An async function");
            }
        };
        return {
            FunctionDeclaration: func,
            FunctionExpression: func,
            ArrowFunctionExpression: func,
            NewExpression(node) {
                if (nameOf(node.callee) === "Promise") {
                    report(node, "new Promise");
                }
            },
            CallExpression(node) {
                const callee = node.callee;
                if (nameOf(callee?.object) === "Promise" || nameOf(callee?.property) === "then") {
                    report(node, "A Promise chain");
                }
            },
            AwaitExpression(node) {
                if (isAtModuleLevel(node)) {
                    report(node, "A top-level await");
                }
            },
        };
    },
};

const noThrow: Rule = {
    create(context) {
        return {
            ThrowStatement(node) {
                context.report({
                    node,
                    message:
                        "No throw in a rewritten directory. Fail with a tagged error; use Effect.die for a bug that cannot happen.",
                });
            },
        };
    },
};

const isEnvironmentOwner = (node: Node | null | undefined) =>
    node?.type === "MetaProperty" ||
    ["Bun", "process"].includes(nameOf(node) ?? "") ||
    ["Bun", "process"].includes(nameOf(node?.property) ?? "");

const noProcessEnv: Rule = {
    create(context) {
        const report = (node: Node) =>
            context.report({
                node,
                message: "Read configuration with Effect Config, not from the environment.",
            });
        return {
            MemberExpression(node) {
                if (nameOf(node.property) === "env" && isEnvironmentOwner(node.object)) {
                    report(node);
                }
            },
            VariableDeclarator(node) {
                if (isEnvironmentOwner(node.init) && node.id?.properties?.some((item) => nameOf(item.key) === "env")) {
                    report(node);
                }
            },
            ImportDeclaration(node) {
                if (
                    ["bun", "node:process", "process"].includes(specifier(node.source) ?? "") &&
                    node.specifiers?.some((item) => nameOf(item.imported) === "env")
                ) {
                    report(node);
                }
            },
        };
    },
};

export default {
    meta: { name: "iglo" },
    rules: {
        "no-global-state": noGlobalState,
        "no-process-env": noProcessEnv,
        "no-raw-async": noRawAsync,
        "no-reexport": noReexport,
        "no-relative-src-import": noRelativeSourceImport,
        "no-throw": noThrow,
    },
};
