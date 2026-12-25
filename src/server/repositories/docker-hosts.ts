import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { SentID } from "@/server/monitor-id";
import { findsRow, IdRow, storedTable } from "@/server/repositories/stored-table";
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

/** The Docker hosts of each account. */
export class DockerHostRepository extends Context.Service<
    DockerHostRepository,
    {
        list(userID: number | null): Effect.Effect<ReadonlyArray<DockerHostEntry>, SqliteError>;
        add(input: DockerHostInput, userID: number | null): Effect.Effect<number, SqliteError>;
        change(
            id: typeof SentID.Type,
            input: DockerHostInput,
            userID: number | null
        ): Effect.Effect<number, DockerHostNotFound | SqliteError>;
        /** Its monitors keep running without a host. */
        delete(id: typeof SentID.Type, userID: number | null): Effect.Effect<void, DockerHostNotFound | SqliteError>;
    }
>()("iglo.monitor/repositories/DockerHostRepository") {
    static readonly layer = Layer.effect(
        DockerHostRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            const notFound = new DockerHostNotFound({ message: "docker host not found" });

            return DockerHostRepository.of({
                list: Effect.fn("DockerHostRepository.list")(function* (userID: number | null) {
                    const rows = yield* hosts.find(sqlite, "user_id = ?", [userID]);
                    return rows.map((row) => ({
                        id: row.id,
                        userID: row.user_id,
                        dockerDaemon: row.docker_daemon,
                        dockerType: row.docker_type,
                        name: row.name,
                    }));
                }),
                add: Effect.fn("DockerHostRepository.add")(function* (input: DockerHostInput, userID: number | null) {
                    const [{ id }] = yield* sqlite.query(
                        IdRow,
                        "INSERT INTO docker_host (user_id, docker_daemon, docker_type, name) VALUES (?, ?, ?, ?) RETURNING id",
                        [userID, input.dockerDaemon, input.dockerType, input.name]
                    );
                    return id;
                }),
                change: Effect.fn("DockerHostRepository.change")(function* (
                    requested: typeof SentID.Type,
                    input: DockerHostInput,
                    userID: number | null
                ) {
                    const [host] = yield* sqlite.query(
                        IdRow,
                        `UPDATE docker_host SET docker_daemon = ?, docker_type = ?, name = ?
                         WHERE id = ? AND user_id = ? RETURNING id`,
                        [input.dockerDaemon, input.dockerType, input.name, requested, userID]
                    );
                    return host === undefined ? yield* notFound : host.id;
                }),
                delete: Effect.fn("DockerHostRepository.delete")((id: typeof SentID.Type, userID: number | null) =>
                    sqlite.transaction(
                        Effect.gen(function* () {
                            const own = "SELECT 1 AS found FROM docker_host WHERE id = ? AND user_id = ?";
                            if (!(yield* findsRow(sqlite, own, [id, userID]))) {
                                return yield* notFound;
                            }
                            yield* sqlite.exec("UPDATE monitor SET docker_host = NULL WHERE docker_host = ?", [id]);
                            yield* sqlite.exec("DELETE FROM docker_host WHERE id = ?", [id]);
                        })
                    )
                ),
            });
        })
    );
}
