import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { openEvents, serverEvents, sessionEvents } from "@/../test/integration-test/contracts/events";
import type { monitorJson } from "@/server/monitor-json";
import type { StoredValue } from "@/server/monitor-record";
import type { Emitter } from "@/server/bun-websocket-server";
import { NoArguments, onNotice, onOpenRequest, onRequest } from "@/server/socket-session";
import type { AnswerCheck } from "@/server/socket-session";
import type { Json, RequestName, ServerEventName, ServerEvents } from "@/wire/events";
import type { Matches, MatchesArguments } from "@/wire/matches";

/**
 * The types that the page and the server share. The compiler does the work: `bun run typecheck` fails if one of these
 * lines is wrong, and `@ts-expect-error` fails if a mistake is not found.
 */

type Same<A, B> = [A, B] extends [B, A] ? true : false;

const holds = <Claims extends ReadonlyArray<true>>(...claims: Claims) => claims.length;

type SentMonitors = Record<string, ReturnType<typeof monitorJson>>;

test("the names of the events are the ones that the contract tests cover", () => {
    const count = holds<
        [
            Same<RequestName, keyof typeof sessionEvents | (typeof openEvents)[number]>,
            Same<ServerEventName, (typeof serverEvents)[number]>,
        ]
    >(true, true);
    expect(count).toBe(2);
});

// The class that sends these has no types yet (#118).
test("the page knows the monitors that the server sends", () => {
    const count = holds<
        [
            Matches<ServerEvents["monitorList"][0], SentMonitors>,
            Matches<ServerEvents["updateMonitorIntoList"][0], SentMonitors>,
        ]
    >(true, true);
    expect(count).toBe(2);
});

test("a difference between the page and the server is found", () => {
    interface Entry {
        id: number;
        name: string | null;
    }
    const count = holds<
        [
            Matches<Entry, { id: number; name: string | null }>,
            Matches<{ at: string }, { at: Date }>,
            Matches<{ done: true }, { done: boolean }>,
            Same<Matches<{ id: number }, Entry>, false>,
            Same<Matches<Entry & { extra?: string }, Entry>, false>,
            Same<Matches<{ id: number; title: string }, Entry>, false>,
            Same<Matches<{ id: string; name: string | null }, Entry>, false>,
            Same<Matches<{ id: number }, { id: number | string }>, false>,
            Same<Matches<Array<{ id: number }>, Array<Entry>>, false>,
            Same<Matches<Array<Entry>, Entry>, false>,
            Same<Matches<string, string | Entry>, false>,
            Same<Matches<Entry, Array<Entry> | Entry>, false>,
            Same<Matches<{ list: Record<string, { id: number }> }, { list: Record<string, Entry> }>, false>,
            Same<Matches<{ at: Date }, { at: Date }>, false>,
            Same<MatchesArguments<ServerEvents["avgPing"], [number, { wrong: string }]>, false>,
            Matches<Record<string, Entry>, Record<string, Entry>>,
            Same<Matches<{ id: number }, Record<string, number>>, false>,
            Same<Matches<Record<string, number>, { id: number }>, false>,
            Same<Matches<{ tag: { id: number } }, { tag?: { id: number } }>, false>,
            Same<Matches<{ data: Json }, { data?: Json }>, false>,
            Same<Matches<{ id: number }, { id?: unknown }>, false>,
            Matches<{ id?: number }, { id?: unknown }>,
        ]
    >(
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        true
    );
    expect(count).toBe(22);
});

/** Without `strict`, which `bun run typecheck` does not set yet, the compiler knows no missing values. */
type Loose = null extends string ? true : false;

test("a value that can be missing on one side only is found", () => {
    const count = holds<
        [
            Same<Matches<{ name: string }, { name: string | null }>, Loose>,
            Same<Matches<{ name: string | null }, { name: string }>, Loose>,
            Same<Matches<{ id: number }, { id: Json | undefined }>, Loose>,
            Same<MatchesArguments<ServerEvents["avgPing"], [number, Json | undefined]>, Loose>,
            Same<Matches<{ tag?: { id: number } }, { tag: { id: number } }>, Loose>,
            Same<
                MatchesArguments<
                    ServerEvents["remoteBrowserList"],
                    [Array<{ id: number; name: string; url: string | null }>]
                >,
                Loose
            >,
        ]
    >(true, true, true, true, true, true);
    expect(count).toBe(6);
});

test("the page may expect less only of a column of the database", () => {
    const count = holds<
        [
            Matches<{ name: string }, { name: unknown }>,
            Matches<{ name: string }, { name: StoredValue }>,
            Same<Matches<{ name: boolean }, { name: StoredValue }>, false>,
            Same<Matches<{ name: string }, { name?: StoredValue }>, false>,
        ]
    >(true, true, true, true);
    expect(count).toBe(4);
});

test("an event that differs from the page cannot be registered", () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const socket = { userID: 1, on: () => {} };
    const tag = { id: 1, name: "a", color: "b" };
    const register = () => {
        onRequest(runtime, socket, { event: "getTags", args: NoArguments }, () => Effect.succeed({ tags: [tag] }));
        // @ts-expect-error -- Another name of a field.
        onRequest(runtime, socket, { event: "getTags", args: NoArguments }, () => Effect.succeed({ list: [tag] }));
        onRequest(runtime, socket, { event: "getTags", args: NoArguments }, () =>
            // @ts-expect-error -- A field that the page does not know.
            Effect.succeed({ tags: [{ ...tag, extra: 1 }] })
        );
        onRequest(runtime, socket, { event: "getTags", args: Schema.Tuple([Schema.String]) }, () =>
            // @ts-expect-error -- An argument that the page does not send.
            Effect.succeed({ tags: [tag] })
        );
        // @ts-expect-error -- A reply without its field.
        onRequest(runtime, socket, { event: "getTags", args: NoArguments }, () => Effect.succeed({}));
        // @ts-expect-error -- An object instead of a list.
        onRequest(runtime, socket, { event: "getTags", args: NoArguments }, () => Effect.succeed({ tags: {} }));
        onRequest(
            runtime,
            socket,
            { event: "getTags", args: NoArguments, refusal: () => ({ ok: false as const, message: "a" }) },
            // @ts-expect-error -- Another name of a field in the refusal.
            () => Effect.succeed({ tags: [tag] })
        );
        onRequest(
            runtime,
            socket,
            { event: "getTags", args: NoArguments, refusal: () => false as const },
            // @ts-expect-error -- A refusal of another type.
            () => Effect.succeed({ tags: [tag] })
        );
        // @ts-expect-error -- An event that the page does not know.
        onRequest(runtime, socket, { event: "getTag", args: NoArguments }, () => Effect.succeed({ tags: [tag] }));
        // @ts-expect-error -- An event that has a reply.
        onNotice(runtime, socket, { event: "getTags", args: NoArguments, module: "tags" }, () => Effect.void);
        onNotice(runtime, socket, { event: "cloudflared_leave", args: NoArguments, module: "a" }, () => Effect.void);
        const text = Schema.Tuple([Schema.String]);
        // @ts-expect-error -- An argument that the page does not send.
        onNotice(runtime, socket, { event: "cloudflared_leave", args: text, module: "a" }, () => Effect.void);
        onOpenRequest(runtime, socket, { event: "needSetup", count: 0 }, () => Effect.succeed(true));
        // @ts-expect-error -- Another number of arguments.
        onOpenRequest(runtime, socket, { event: "needSetup", count: 1 }, () => Effect.succeed(true));
        // @ts-expect-error -- Another type of reply.
        onOpenRequest(runtime, socket, { event: "needSetup", count: 0 }, () => Effect.succeed("yes"));
        // @ts-expect-error -- An event that needs a login.
        onOpenRequest(runtime, socket, { event: "twoFAStatus", count: 0 }, () =>
            Effect.succeed({ ok: true as const, status: true })
        );
        const loggedIn = { ok: true as const, key: "a" };
        // @ts-expect-error -- Another name of a field in a reply that is sent without `onOpenRequest`.
        return loggedIn satisfies AnswerCheck<"login", typeof loggedIn>;
    };
    expect(register).toBeFunction();
});

const sendEvents = (page: Emitter, sent: { at: Date; count: number; maybe: number | null }) => {
    page.emit("refresh");
    page.emit("uptime", 1, 24, sent.count);
    page.emit("avgPing", 1, sent.maybe);
    page.emit("domainInfo", 1, sent.count, sent.at);
    page.emit("maintenanceList", {} as ServerEvents["maintenanceList"][0]);
    // @ts-expect-error -- An event that the page does not know.
    page.emit("reload");
    // @ts-expect-error -- An object without its fields.
    page.emit("info", {});
    // @ts-expect-error -- A period that the page does not know.
    page.emit("uptime", 1, 48, sent.count);
    // @ts-expect-error -- A value that the page does not expect.
    page.emit("domainInfo", 1, "soon", sent.at);
    // @ts-expect-error -- One argument less.
    page.emit("avgPing", 1);
    // @ts-expect-error -- One argument more.
    page.emit("refresh", 1);
    // @ts-expect-error -- A list without its fields.
    page.emit("remoteBrowserList", [{ id: 1, url: "ws://browser.test" }]);
};

test("an event whose data differs from the page cannot be sent", () => {
    expect(sendEvents).toBeFunction();
});
