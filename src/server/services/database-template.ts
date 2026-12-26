import path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { isCompiledBinary } from "@/server/app-paths";
import { getEmbeddedDatabaseTemplatePath } from "@/server/database-template";
import { runCommandSync } from "@/server/process-helper";
import { errorMessage } from "@/server/services/error-message";

export class DatabaseTemplateError extends Schema.TaggedError<DatabaseTemplateError>()("DatabaseTemplateError", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

// Source runs only; the executable embeds its template.
const checkoutRoot = path.join(import.meta.dirname, "../../..");

// Generated again for every new database, so that it is never missing or older than the schema. Run by package script
// name: Bun bundles a script whose path appears here.
const generateTemplate = Effect.try({
    try: () => {
        const result: { code: number; stderr: string } = runCommandSync(process.execPath, ["run", "build:kuma-db"], {
            cwd: checkoutRoot,
        });
        if (result.code !== 0) {
            throw new Error(result.stderr);
        }
        return path.join(checkoutRoot, "out/kuma.db");
    },
    catch: (cause) =>
        new DatabaseTemplateError({
            message: `Failed to generate the database template: ${errorMessage(cause)}`,
            cause,
        }),
});

const embeddedTemplate = Effect.suspend(() => {
    const templatePath = getEmbeddedDatabaseTemplatePath();
    return templatePath === null
        ? Effect.fail(new DatabaseTemplateError({ message: "Compiled database template was not registered." }))
        : Effect.succeed(templatePath);
});

/** The empty `kuma.db` that a new installation starts with. */
export class DatabaseTemplate extends Context.Service<
    DatabaseTemplate,
    {
        /** The path of a template that matches the schema of this version. Needed only when there is no database yet. */
        readonly prepare: Effect.Effect<string, DatabaseTemplateError>;
    }
>()("iglo.monitor/services/DatabaseTemplate") {
    static readonly layer = Layer.sync(DatabaseTemplate, () => ({
        prepare: isCompiledBinary() ? embeddedTemplate : generateTemplate,
    }));
}
