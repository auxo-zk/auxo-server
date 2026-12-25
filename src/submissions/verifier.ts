import { DealingProof, ResponseProof } from '@auxo-dev/dkg';
import { VerificationKey, verify } from 'o1js';

type Key = VerificationKey | { data: string };

/**
 * Verifies proofs of submissions with the key of their program
 */
export class ProofVerifier {
    private key?: Key;

    setKey(key: Key) {
        this.key = key;
    }

    async verify(proof: DealingProof | ResponseProof): Promise<boolean> {
        if (!this.key) throw new Error('The program is not compiled!');
        try {
            return await verify(proof, this.key as VerificationKey);
        } catch {
            return false;
        }
    }
}
