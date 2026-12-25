import { setImmediate } from 'timers/promises';
import { Logger } from '@nestjs/common';
import {
    AccountUpdate,
    Field,
    Mina,
    PrivateKey,
    PublicKey,
    SmartContract,
    fetchAccount,
    fetchCurrentSlot,
} from 'o1js';
import { Config } from '../config/config';
import { completeHistory, fetchFinalBlock } from './history';

export type ChainEvent = { type: string; data: unknown; slot: number };

/**
 * Slots after which a transaction that was not included is considered lost.
 * It is the same as OPEN_DELAY of the contracts.
 */
export const LOST_AFTER = 20;

/**
 * Call it after a proof and before the next request. Proving blocks the event
 * loop, so connections that were closed meanwhile still seem to be open, and
 * a request that uses one fails.
 */
export const updateConnections = () => setImmediate();

/**
 * Everything that is read from or sent to the network
 */
export class Chain {
    protected readonly logger = new Logger(Chain.name);
    // Transactions can be sent before earlier ones are included
    private nonce?: { next: number; confirmed: number; slot: number };

    constructor(protected readonly config: Config) {}

    connect() {
        const { networkId, minaUrl, archiveUrl } = this.config;
        const { startBlock, archiveRange } = this.config;
        const network = Mina.Network({
            networkId: networkId as 'devnet',
            mina: minaUrl,
            archive: archiveUrl,
        });
        completeHistory(network, {
            startBlock,
            range: archiveRange,
            getFinalBlock: () => fetchFinalBlock(archiveUrl),
        });
        Mina.setActiveInstance(network);
    }

    /**
     * Update an account, whose state can be read from its contract afterwards
     * @returns Whether it exists
     */
    async load(address: PublicKey): Promise<boolean> {
        const { account, error } = await fetchAccount({ publicKey: address });
        if (account) return true;
        if (error?.statusCode === 404) return false;
        throw new Error(`Can not read an account: ${error?.statusText}`);
    }

    async getSlot(): Promise<number> {
        return Number((await fetchCurrentSlot()).toString());
    }

    /**
     * Events of a contract. Their order is not reliable: use their content.
     */
    async fetchEvents(contract: SmartContract): Promise<ChainEvent[]> {
        const events = await contract.fetchEvents();
        return events
            .filter((e) => e.chainStatus !== 'orphaned')
            .map(({ type, event, globalSlot }) => ({
                type,
                data: event.data,
                slot: Number(globalSlot.toString()),
            }));
    }

    /**
     * Actions of an account that dispatches one at a time, in order
     * @param from Action state before the first one
     */
    async fetchActions(address: PublicKey, from: Field): Promise<Field[][]> {
        const result = await Mina.fetchActions(address, {
            fromActionState: from,
        });
        if (!Array.isArray(result))
            throw new Error(`Can not read actions: ${result.error.statusText}`);
        return result.map(({ actions }) => {
            if (actions.length !== 1) throw new Error('Unexpected actions!');
            return actions[0].map((e) => Field(e));
        });
    }

    /**
     * Prove and send a transaction, without waiting until it is included
     * @returns Its hash
     */
    async send(key: PrivateKey, call: () => Promise<void>): Promise<string> {
        const sender = key.toPublicKey();
        const nonce = await this.getNonce(sender);
        const transaction = await Mina.transaction(
            { sender, fee: this.config.fee, nonce },
            call,
        );
        await transaction.prove();
        await updateConnections();
        try {
            const pending = await transaction.sign([key]).send();
            if (pending.status === 'rejected')
                throw new Error(pending.errors.join(', '));
            this.nonce!.next = nonce + 1;
            // It is sent, so this must not fail
            this.nonce!.slot = await this.getSlot().catch(
                () => this.nonce!.slot,
            );
            return pending.hash;
        } catch (error) {
            // Something else has used it, read it again next time
            if (/nonce/i.test(String(error))) this.nonce = undefined;
            throw error;
        }
    }

    private async getNonce(sender: PublicKey): Promise<number> {
        if (!(await this.load(sender)))
            throw new Error('The fee payer has no account!');
        const confirmed = Number(Mina.getAccount(sender).nonce.toString());
        const slot = await this.getSlot();
        const last = this.nonce;
        if (!last || confirmed >= last.next)
            this.nonce = { next: confirmed, confirmed, slot };
        else if (confirmed > last.confirmed)
            this.nonce = { ...last, confirmed, slot };
        else if (slot - last.slot >= LOST_AFTER) {
            this.logger.warn('Transactions were lost, sending them again');
            this.nonce = { next: confirmed, confirmed, slot };
        }
        return this.nonce!.next;
    }
}

export function nextActionState(state: Field, action: Field[]): Field {
    return AccountUpdate.Actions.updateSequenceState(
        state,
        AccountUpdate.Actions.hash([action]),
    );
}
