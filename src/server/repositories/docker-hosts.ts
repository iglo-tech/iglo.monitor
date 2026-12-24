import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { IdRow, storedTable } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

export class DockerHostNotFound extends Schema.TaggedError<DockerHostNotFound>()("DockerHostNotFound", {
    message: Schema.String,
}) {}

/** As a client sends it. The database refuses what it cannot store. */
export interface DockerHostInput {
    readonly name?: unknown;
    readonly dockerType?: unknown;
    readonly dockerDaemon?: unknown;
}

export interface DockerHostEntry {
    readonly id: number;
    readonly userID: unknown;
    readonly dockerDaemon: unknown;
    readonly dockerType: unknown;
    readonly name: unknown;
}

const hosts = storedTable("docker_host", ["user_id", "docker_daemon", "docker_type", "name"]);
const OWN = "id = ? AND user_id = ?";

/** The Docker hosts of each account. */
export class DockerHosts extends Context.Service<
    DockerHosts,
    {
        list(userID: number | null): Effect.Effect<ReadonlyArray<DockerHostEntry>, SqliteError>;
        add(input: DockerHostInput, userID: number | null): Effect.Effect<number, SqliteError>;
        change(
            id: number,
            input: DockerHostInput,
            userID: number | null
        ): Effect.Effect<number, DockerHostNotFound | SqliteError>;
        /** Its monitors keep running without a host. */
        delete(id: number, userID: number | null): Effect.Effect<void, DockerHostNotFound | SqliteError>;
    }
>()("iglo.monitor/repositories/DockerHosts") {
    static readonly layer = Layer.effect(
        DockerHosts,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            const findOwn = Effect.fnUntraced(function* (id: number, userID: number | null) {
                const [host] = yield* hosts.find(sqlite, OWN, [id, userID]);
                return host ?? (yield* new DockerHostNotFound({ message: "docker host not found" }));
            });

            return DockerHosts.of({
                list: Effect.fn("DockerHosts.list")(function* (userID: number | null) {
                    const rows = yield* hosts.find(sqlite, "user_id = ?", [userID]);
                    return rows.map((row) => ({
                        id: row.id,
                        userID: row.user_id,
                        dockerDaemon: row.docker_daemon,
                        dockerType: row.docker_type,
                        name: row.name,
                    }));
                }),
                add: Effect.fn("DockerHosts.add")(function* (input: DockerHostInput, userID: number | null) {
                    const [{ id }] = yield* sqlite.getAll(
                        IdRow,
                        "INSERT INTO docker_host (user_id, docker_daemon, docker_type, name) VALUES (?, ?, ?, ?) RETURNING id",
                        [userID, input.dockerDaemon, input.dockerType, input.name]
                    );
                    return id;
                }),
                change: Effect.fn("DockerHosts.change")(function* (
                    requested: number,
                    input: DockerHostInput,
                    userID: number | null
                ) {
                    const { id } = yield* findOwn(requested, userID);
                    yield* sqlite.exec(
                        "UPDATE docker_host SET docker_daemon = ?, docker_type = ?, name = ? WHERE id = ?",
                        [input.dockerDaemon, input.dockerType, input.name, id]
                    );
                    return id;
                }),
                delete: Effect.fn("DockerHosts.delete")(function* (requested: number, userID: number | null) {
                    const { id } = yield* findOwn(requested, userID);
                    yield* sqlite.exec("UPDATE monitor SET docker_host = NULL WHERE docker_host = ?", [id]);
                    yield* sqlite.exec("DELETE FROM docker_host WHERE id = ?", [id]);
                }),
            });
        })
    );
}
