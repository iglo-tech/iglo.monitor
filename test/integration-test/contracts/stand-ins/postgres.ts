/** A PostgreSQL server that takes one password and answers every query with one row. */
import { StandIn } from "@/../test/integration-test/contracts/monitor-checks";

const int32 = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32BE(value);
    return bytes;
};
const int16 = (value: number) => int32(value).subarray(2);
const text = (value: string) => Buffer.from(`${value}\0`);

const message = (type: string, ...parts: Array<Buffer>) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};

const ready = message("Z", Buffer.from("I"));
const passwordWanted = message("R", int32(3));
const loggedIn = Buffer.concat([message("R", int32(0)), ready]);
const row = Buffer.concat([
    message("T", int16(1), text("value"), int32(0), int16(0), int32(25), int16(-1), int32(-1), int16(0)),
    message("D", int16(1), int32(1), Buffer.from("1")),
    message("C", text("SELECT 1")),
    ready,
]);
const refusal = (login: string) =>
    message("E", text("SFATAL"), text("C28P01"), text(`Mpassword authentication failed for user "${login}"`), text(""));

interface Options {
    /** The name in the text for a refused login. */
    login?: string;
    /** Gets the text of each query. */
    onQuery?: (query: string) => void;
    /** The client says that it leaves. */
    onGoodbye?: () => void;
    /** Without it, a query gets no answer. */
    isAnswering?: boolean;
}

export function postgresStandIn(
    password: string,
    { login = "user", onQuery = () => {}, onGoodbye = () => {}, isAnswering = true }: Options = {}
) {
    return new StandIn({
        data: (socket, data) => {
            // The first message of a client has no type.
            if (data.readUInt8(0) === 0) {
                socket.write(passwordWanted);
            } else if (data.subarray(0, 1).toString() === "p") {
                const sent = data.subarray(5, data.indexOf(0, 5)).toString();
                socket.write(sent === password ? loggedIn : refusal(login));
            } else if (data.subarray(0, 1).toString() === "Q") {
                onQuery(data.subarray(5, data.indexOf(0, 5)).toString());
                if (isAnswering) {
                    socket.write(row);
                }
            } else {
                if (data.subarray(0, 1).toString() === "X") {
                    onGoodbye();
                }
                socket.end();
            }
        },
    });
}
