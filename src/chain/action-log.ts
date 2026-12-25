import { Field, PublicKey } from 'o1js';
import { Chain, nextActionState } from './chain';

/**
 * Copy of an account's actions from a state, which only fetches new ones
 */
export class ActionLog {
    actions: Field[][] = [];
    private end: Field;

    constructor(readonly start: Field) {
        this.end = start;
    }

    /**
     * @param latest Action state of the account
     * @returns Whether all actions are known
     */
    async update(
        chain: Chain,
        address: PublicKey,
        latest: Field,
    ): Promise<boolean> {
        if (this.isAt(latest)) return true;
        let actions: Field[][];
        try {
            actions = await chain.fetchActions(address, this.end);
        } catch (error) {
            // Blocks could be replaced, so start again next time
            this.reset();
            throw error;
        }
        for (const action of actions) {
            this.end = nextActionState(this.end, action);
            this.actions.push(action);
            // The archive node can be ahead of the account
            if (this.isAt(latest)) return true;
        }
        if (actions.length > 0) this.reset();
        return false;
    }

    private isAt(state: Field) {
        return this.end.toBigInt() === state.toBigInt();
    }

    private reset() {
        this.actions = [];
        this.end = this.start;
    }
}
