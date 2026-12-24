// @ts-nocheck

import { SUPPORTED_PROXY_PROTOCOLS, validateProxyDefinition } from "@/server/proxy-validation";

class Proxy {
    static readonly SUPPORTED_PROXY_PROTOCOLS = SUPPORTED_PROXY_PROTOCOLS;

    /**
     * Saves and updates given proxy entity
     * @param {object} proxy Proxy to store
     * @param {number} proxyID ID of proxy to update
     * @param {number} userID ID of user the proxy belongs to
     * @returns {Promise<Model>} Updated proxy
     */
    static async save(store, proxy, proxyID, userID) {
        const validated = validateProxyDefinition(proxy);
        let model;

        if (proxyID) {
            model = await store.findOne("proxy", " id = ? AND user_id = ? ", [proxyID, userID]);

            if (!model) {
                throw new Error("proxy not found");
            }
        } else {
            model = store.createModel("proxy");
        }

        model.user_id = userID;
        Object.assign(model, validated);

        await inTransaction(store, async (transaction) => {
            // When proxy is default update deactivate old default proxy
            if (validated.default) {
                await transaction.exec("UPDATE proxy SET `default` = 0 WHERE `default` = 1 AND user_id = ?", [userID]);
            }
            await transaction.saveModel(model);
            if (proxy.applyExisting) {
                await transaction.exec("UPDATE monitor SET proxy_id = ? WHERE user_id = ?", [model.id, userID]);
            }
        });

        return model;
    }

    /**
     * Deletes proxy with given id and removes it from monitors
     * @param {number} proxyID ID of proxy to delete
     * @param {number} userID ID of proxy owner
     * @returns {Promise<void>}
     */
    static async delete(store, proxyID, userID) {
        const model = await store.findOne("proxy", " id = ? AND user_id = ? ", [proxyID, userID]);

        if (!model) {
            throw new Error("proxy not found");
        }

        await inTransaction(store, async (transaction) => {
            await transaction.exec("UPDATE monitor SET proxy_id = null WHERE proxy_id = ?", [proxyID]);
            await transaction.deleteModel(model);
        });
    }

    /**
     * Reload proxy settings for current monitors
     * @returns {Promise<void>}
     */
    static async reloadProxy(store, monitorList) {
        const proxyIDs = await store.getAssoc("SELECT id, proxy_id FROM monitor");

        for (const monitorID in monitorList) {
            if (monitorID in proxyIDs) {
                monitorList[monitorID].proxy_id = proxyIDs[monitorID];
            }
        }
    }
}

/**
 * Stores every write of `work` or none of them
 * @param {SQLiteStore} store Store to write to
 * @param {(transaction: StoreTransaction) => Promise<void>} work Must use only the transaction, which holds the write lock
 * @returns {Promise<void>}
 */
async function inTransaction(store, work) {
    const transaction = await store.begin();
    try {
        await work(transaction);
        await transaction.commit();
    } catch (error) {
        await transaction.rollback();
        throw error;
    }
}

export { Proxy };
