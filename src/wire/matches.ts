import type { Json } from "@/wire/events";

/** The names of the fields of every member of a union. */
export type KeysOf<T> = T extends unknown ? keyof T : never;
/** What a field can be in any member of a union. A member without it gives `undefined`. */
type Field<T, Key> = T extends unknown ? (Key extends keyof T ? T[Key] : undefined) : never;
/** `true` if a member of a union can be without the field, and `never` otherwise. `unknown` as its type hides that. */
type CanLack<T, Key> = T extends unknown
    ? Key extends keyof T
        ? Record<never, never> extends Pick<T, Key>
            ? true
            : never
        : true
    : never;

type Plain<T> = Exclude<T, object>;
/** JSON has no dates, so they arrive as text. */
type SentPlain<T> = Plain<T> | (Extract<T, Date> extends never ? never : string);
type Lists<T> = Extract<T, ReadonlyArray<unknown>>;
type Records<T> = Exclude<Extract<T, object>, ReadonlyArray<unknown>>;

type AllOf<Results> = [Results] extends [true] ? true : false;
type Both<First, Second> = First extends true ? Second : false;
/** The compiler often knows only `boolean` for what the server writes as `true` or `false`. */
type WidenBoolean<T> = [Extract<T, boolean>] extends [never] ? T : boolean | T;
type Fits<Part, Whole> = [Part] extends [Whole] ? true : false;

/**
 * Text, numbers, booleans and missing values. They must be the same on both sides, except for a column of the database.
 * Only a column can hold bytes, and an imported database can have anything in it, so there the page may expect less. It
 * still has to know that a value can be missing.
 */
type MatchesPlain<Page, Server> = [Uint8Array] extends [Server]
    ? Both<Fits<Plain<Page>, SentPlain<Server>>, Fits<Extract<Server, undefined>, Page>>
    : Both<Fits<Plain<Page>, SentPlain<Server>>, Fits<SentPlain<Server>, WidenBoolean<Plain<Page>>>>;

type MatchesLists<Page, Server> = [Page] extends [never]
    ? Fits<Server, never>
    : [Server] extends [never]
      ? false
      : Page extends ReadonlyArray<infer PageItem>
        ? Matches<PageItem, Server extends ReadonlyArray<infer ServerItem> ? ServerItem : never>
        : false;

/** Where the server can leave a field out, the page has to say so too. */
type MatchesField<Page, Server, Key> = Both<
    Fits<CanLack<Server, Key>, CanLack<Page, Key>>,
    Matches<Field<Page, Key>, Field<Server, Key>>
>;

type MatchesFields<Page, Server> = AllOf<{ [Key in KeysOf<Page>]: MatchesField<Page, Server, Key> }[KeysOf<Page>]>;

/** Any name can be missing from a dictionary, so there a missing value is no difference. */
type MatchesRecords<Page, Server> = [Page] extends [never]
    ? Fits<Server, never>
    : [Server] extends [never]
      ? false
      : string extends KeysOf<Server>
        ? Both<Fits<string, KeysOf<Page>>, Matches<Page[keyof Page], Exclude<Server[keyof Server], undefined>>>
        : Both<Fits<KeysOf<Page>, KeysOf<Server>>, Fits<KeysOf<Server>, KeysOf<Page>>> extends true
          ? [KeysOf<Page>] extends [never]
              ? true
              : MatchesFields<Page, Server>
          : false;

type MatchesObjects<Page, Server> = Both<
    MatchesLists<Lists<Page>, Lists<Server>>,
    MatchesRecords<Records<Page>, Exclude<Records<Server>, Date | Uint8Array>>
>;

/**
 * Whether the type can be any JSON. Without `strict`, JSON also fits into `{}`, but that is only an object. `any` counts as
 * an object too, and it is the only type that `1 & Server` turns into something that `0` fits into.
 */
type AcceptsJson<Server> = [Json] extends [Server] ? ([Server] extends [object] ? Fits<0, 1 & Server> : true) : false;

/** Any type can stand for any JSON, but the page has to know that the value can be missing. */
type MatchesJson<Page, Server> = unknown extends Server ? true : Fits<Extract<Server, undefined>, Page>;

/**
 * One call sends only some of the values that an event can have, so for text, numbers and booleans it is enough that the
 * page expects what is sent.
 */
type MatchesArgument<Page, Server> =
    AcceptsJson<Server> extends true
        ? MatchesJson<Page, Server>
        : Both<
              Fits<SentPlain<Server>, Plain<Page>>,
              [Extract<Server, object>] extends [Date] ? true : MatchesObjects<Page, Server>
          >;

/** Compares all arguments of an event that the server sends. */
export type MatchesArguments<Page extends ReadonlyArray<unknown>, Server extends ReadonlyArray<unknown>> =
    Fits<Page["length"], Server["length"]> extends true
        ? AllOf<
              {
                  [Index in keyof Page]: Index extends keyof Server
                      ? MatchesArgument<Page[Index], Server[Index]>
                      : false;
              }[number]
          >
        : false;

/**
 * Whether the page knows exactly the fields and the values that the server sends. A field that can be any JSON on the
 * server allows any type. The page has a narrower type there, and `events.ts` says why.
 */
export type Matches<Page, Server> =
    AcceptsJson<Server> extends true
        ? MatchesJson<Page, Server>
        : Both<MatchesPlain<Page, Server>, MatchesObjects<Page, Server>>;
