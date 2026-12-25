import {
    EncryptionBatch,
    EncryptionBatchProof,
    NextKey,
    RequesterContract,
} from '@auxo-dev/dkg';
import {
    DeployArgs,
    Field,
    PublicKey,
    SmartContract,
    State,
    method,
    state,
} from 'o1js';

/**
 * The smallest use case: everyone can do everything
 */
export class UseCase extends SmartContract {
    @state(PublicKey) requester = State<PublicKey>();

    async deploy(args?: DeployArgs & { requester: PublicKey }) {
        await super.deploy(args);
        if (args) this.requester.set(args.requester);
    }

    private getRequester() {
        return new RequesterContract(this.requester.getAndRequireEquals());
    }

    @method async start(groups: Field, next: NextKey) {
        await this.getRequester().useKey(groups, next);
    }

    @method async submit(batch: EncryptionBatch, proof: EncryptionBatchProof) {
        await this.getRequester().addEncryptions(batch, proof);
    }

    @method async stop() {
        await this.getRequester().stop();
    }
}
