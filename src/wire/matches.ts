import type { Json } from "@/wire/events";

/** The names of the fields of every member of a union. */
export type KeysOf<T> = T extends unknown ? keyof T : never;
/** What a field can be in any member of a union. A member without it gives `undefined`. */
type Field<T, Key> = T extends unknown ? (Key extends keyof T ? T[Key] : undefined) : never;

type Plain<T> = Exclude<T, object>;
/** JSON has no dates, so they arrive as text. */
type SentPlain<T> = Plain<T> | (Extract<T, Date> extends never ? never : string);
type Lists<T> = Extract<T, ReadonlyArray<unknown>>;
type Records<T> = Exclude<Extract<T, object>, ReadonlyArray<unknown>>;

type AllOf<Results> = [Results] extends [true] ? true : false;

type MatchesLists<Page, Server> = [Page] extends [never]
    ? true
    : [Server] extends [never]
      ? false
      : Page extends ReadonlyArray<infer PageItem>
        ? Matches<PageItem, Server extends ReadonlyArray<infer ServerItem> ? ServerItem : never>
        : false;

type MatchesFields<Page, Server> = AllOf<
    { [Key in KeysOf<Page>]: Matches<Field<Page, Key>, Field<Server, Key>> }[KeysOf<Page>]
>;

type MatchesRecords<Page, Server> = [Page] extends [never]
    ? true
    : [Server] extends [never]
      ? false
      : string extends KeysOf<Server>
        ? AllOf<Matches<Page[keyof Page], Server[keyof Server]>>
        : [KeysOf<Page>] extends [KeysOf<Server>]
          ? [KeysOf<Server>] extends [KeysOf<Page>]
              ? [KeysOf<Page>] extends [never]
                  ? true
                  : MatchesFields<Page, Server>
              : false
          : false;

/**
 * Whether the page knows exactly the fields that the server sends, and expects no value that the server never sends.
 * The type of the page may be narrower. A field that can be any JSON on the server allows any type.
 */
export type Matches<Page, Server> = [Json] extends [Server]
    ? true
    : [Plain<Page>] extends [SentPlain<Server>]
      ? MatchesLists<Lists<Page>, Lists<Server>> extends true
          ? MatchesRecords<Records<Page>, Exclude<Records<Server>, Date | Uint8Array>>
          : false
      : false;
