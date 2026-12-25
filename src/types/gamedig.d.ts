declare module "gamedig" {
    interface Game {
        readonly name: string;
        readonly options?: Readonly<Record<string, number | string | boolean>>;
        readonly extra?: Readonly<Record<string, number | string | boolean>>;
    }

    export const games: Readonly<Record<string, Game>>;

    interface QueryOptions {
        readonly type: unknown;
        readonly host: unknown;
        readonly port: unknown;
        readonly givenPortOnly: unknown;
        readonly socketTimeout: unknown;
        readonly attemptTimeout: unknown;
        readonly token?: unknown;
    }

    export const GameDig: {
        query(options: QueryOptions): Promise<{ ping: number; name: string }>;
    };
}
