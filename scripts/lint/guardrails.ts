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
    operator?: string;
    typeName?: Node;
    typeArguments?: Node | null;
    typeAnnotation?: Node | null;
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

const WRAPPERS = new Set(["ParenthesizedExpression", "TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression"]);

function unwrap(node: Node | null | undefined): Node | null | undefined {
    return node && WRAPPERS.has(node.type) ? unwrap(node.expression) : node;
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
                const isImportedType = (node: Node | null | undefined) => {
                    const type = node?.type === "TSTypeAliasDeclaration" ? node.typeAnnotation : undefined;
                    let name = type?.type === "TSTypeReference" && !type.typeArguments ? type.typeName : undefined;
                    while (name?.left) {
                        name = name.left;
                    }
                    return !!name && imported.has(name.name);
                };
                for (const node of statements) {
                    const declaration = node.declaration;
                    const reexports =
                        node.type === "ExportAllDeclaration" ||
                        (node.type === "ExportNamedDeclaration" &&
                            (!!node.source ||
                                !!node.specifiers?.some((item) => isImport(item.local)) ||
                                !!declaration?.declarations?.some((item) => isImport(item.init)) ||
                                isImportedType(declaration))) ||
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

/** Whether the type annotation forbids changing the value. */
function isReadonlyType(annotation: Node | null | undefined, value: Node | null | undefined) {
    const type = annotation?.typeAnnotation;
    if (type?.type === "TSTypeOperator") {
        return type.operator === "readonly";
    }
    const name = type?.type === "TSTypeReference" ? nameOf(type.typeName) : undefined;
    // `Readonly<T>` freezes the properties of a literal, but not the contents of a Map or a Set.
    return (
        ["ReadonlyArray", "ReadonlyMap", "ReadonlySet"].includes(name ?? "") ||
        (name === "Readonly" && value?.type !== "NewExpression")
    );
}

/** `as const`, also inside `satisfies` and parentheses. */
function isConstAssertion(node: Node | null | undefined): boolean {
    if (!node || !WRAPPERS.has(node.type)) {
        return false;
    }
    const type = node.typeAnnotation;
    return (type?.type === "TSTypeReference" && nameOf(type.typeName) === "const") || isConstAssertion(node.expression);
}

/**
 * Whether a value kept for the life of the process is there to be changed. `as const` and a read-only type
 * freeze literals, so they excuse an empty one, but never what is constructed inside.
 */
function isMutableInstance(init: Node | null | undefined, annotation?: Node | null, inFrozen = false): boolean {
    const value = unwrap(init);
    const readonly = isReadonlyType(annotation, value);
    // A read-only type on a constructed collection is about that collection itself.
    if (readonly && value?.type === "NewExpression") {
        return false;
    }
    const frozen = inFrozen || readonly || isConstAssertion(init);
    const holds = (item: unknown) => isNode(item) && isMutableInstance(item, undefined, frozen);
    if (value?.type === "ArrayExpression") {
        // A table of instances is a constant; where it claims to be frozen, the claim is checked.
        return frozen ? !!value.elements?.some(holds) : value.elements?.length === 0;
    }
    if (value?.type === "ObjectExpression") {
        return (!frozen && value.properties?.length === 0) || !!value.properties?.some((item) => holds(item.value));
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
                message: `${what} is process-global state. Give it an owner (an instance or an Effect service), or mark a constant table with \`as const\`.`,
            });
        const staticField = (node: Node) => {
            const value = isNode(node.value) ? node.value : undefined;
            if (node.static && !node.declare && (!node.readonly || isMutableInstance(value, node.typeAnnotation))) {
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
                } else if (node.declarations?.some((item) => isMutableInstance(item.init, item.id?.typeAnnotation))) {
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

const PROMISE_BOUNDARIES = ["promise", "tryPromise"];
/** `bun:sqlite` rolls a transaction back when its synchronous callback throws, inside `Effect.try`. */
const THROW_BOUNDARIES = [...PROMISE_BOUNDARIES, "try"];

/** Whether the function is the callback that one of these `Effect` methods runs. */
function isCallbackOf(func: Node, methods: Array<string>) {
    let argument = func;
    if (argument.parent?.type === "Property" && nameOf(argument.parent.key) === "try" && argument.parent.parent) {
        argument = argument.parent.parent;
    }
    const callee = argument.parent?.type === "CallExpression" ? argument.parent.callee : undefined;
    return nameOf(callee?.object) === "Effect" && methods.includes(nameOf(callee?.property) ?? "");
}

/** Whether the code is lexically inside such a callback, where the other side's conventions apply. */
function isInsideCallbackOf(node: Node, methods: Array<string>) {
    let current: Node | null = node;
    while (current) {
        if (/Function/.test(current.type) && isCallbackOf(current, methods)) {
            return true;
        }
        current = current.parent;
    }
    return false;
}

const noRawAsync: Rule = {
    create(context) {
        const report = (node: Node, what: string) => {
            if (!isInsideCallbackOf(node, PROMISE_BOUNDARIES)) {
                context.report({
                    node,
                    message: `${what} in rewritten code. Return an Effect, and keep Promise code inside Effect.tryPromise.`,
                });
            }
        };
        const func = (node: Node) => {
            if (node.async) {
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
                if (isInsideCallbackOf(node, THROW_BOUNDARIES)) {
                    return;
                }
                context.report({
                    node,
                    message:
                        "No throw in rewritten code. Fail with a tagged error; use Effect.die for a bug that cannot happen.",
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
