import { SQLiteStore } from "@/server/sqlite-store";
import readline from "readline";
import { AccountRepository } from "@/server/repositories/accounts";
import { parseArgs } from "@/server/args";
import { errorMessage } from "@/server/services/error-message";
import { makeDatabaseRuntime } from "./database";

const args = parseArgs(process.argv);

console.log("== iglo.monitor Remove 2FA Tool ==");
console.log("Loading the database");

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
});

const main = async () => {
    const store = new SQLiteStore();
    const database = makeDatabaseRuntime(args, store);

    try {
        await database.context();
        // No need to actually reset the password for testing, just make sure no connection problem. It is ok for now.
        if (!process.env.TEST_BACKEND) {
            const user = await database.runPromise(AccountRepository.use(({ first }) => first));
            if (!user) {
                throw new Error("user not found, have you installed?");
            }

            console.log("Found user: " + user.username);

            let ans = await question("Are you sure want to remove 2FA? [y/N]");

            if (ans.toLowerCase() === "y") {
                await database.runPromise(AccountRepository.use((accounts) => accounts.disableTwoFactor(user.id)));
                console.log("2FA has been removed successfully.");
            }
        }
    } catch (e) {
        console.error("Error: " + errorMessage(e));
        process.exitCode = 1;
    }

    const opened = store.isOpen();
    await database.dispose();
    rl.close();

    if (opened) {
        console.log("Finished.");
    }
};

/** Asks the user a question and returns the answer. */
function question(question: string) {
    return new Promise<string>((resolve) => {
        rl.question(question, (answer) => {
            resolve(answer);
        });
    });
}

if (!process.env.TEST_BACKEND) {
    main();
}

export { main };
