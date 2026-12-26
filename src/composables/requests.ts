import { socketRequest } from "@/composables/useSocket";
import type { Answer, AnsweredName, Requests } from "@/wire/events";

/** What the user can do if nobody knows whether the server carried out the request. */
const lostMessages = {
    /** For a request that can simply be sent again. */
    repeat: "connectionLostTryAgain",
    /** For a new entry, which a second save could add twice. */
    add: "connectionLostCheckList",
    /** For a new API key, which only the lost reply had. */
    addKey: "connectionLostCheckKeys",
    /** For a changed password, which the next login may already need. */
    newPassword: "connectionLostNewPassword",
};

/** What every reply of a form has. */
export interface Reply {
    ok: boolean;
    msg?: string;
    msgi18n?: boolean;
    /** The connection was lost before the reply. `msg` says what to do. */
    lost?: boolean;
}

type Lost = Required<Reply> & { ok: false; lost: true };

/**
 * Sends a request of a form and always ends, so that the form can be used again: with the reply of the server, or with
 * a refusal if the connection is lost. Without a connection nothing is sent, also not later.
 */
export async function request<Name extends AnsweredName>(
    event: Name,
    args: Requests[Name]["args"],
    afterLoss: keyof typeof lostMessages
): Promise<(Answer<Name> & { lost?: undefined }) | Lost> {
    const result = await socketRequest(event, args);
    if ("reply" in result) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The server never sends `lost`.
        return result.reply as Answer<Name> & { lost?: undefined };
    }
    const msg = lostMessages[result.lost === "unsent" ? "repeat" : afterLoss];
    return { ok: false, lost: true, msg, msgi18n: true };
}
