import { socketRequest } from "@/composables/useSocket";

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

export interface Reply {
    ok: boolean;
    msg?: string;
    msgi18n?: boolean;
    /** The connection was lost before the reply. `msg` says what to do. */
    lost?: boolean;
    /** The new tag, in the reply to `addTag`. */
    tag?: { id: number };
    /** The new login, in the replies to `login` and `changePassword`. */
    token?: string;
}

/**
 * Sends a request of a form and always ends, so that the form can be used again: with the reply of the server, or with
 * a refusal if the connection is lost. Without a connection nothing is sent, also not later.
 */
export async function request(
    event: string,
    args: Array<unknown>,
    afterLoss: keyof typeof lostMessages
): Promise<Reply> {
    const result = await socketRequest<Reply>(event, args);
    if ("reply" in result) {
        return result.reply;
    }
    const msg = lostMessages[result.lost === "unsent" ? "repeat" : afterLoss];
    return { ok: false, lost: true, msg, msgi18n: true };
}
