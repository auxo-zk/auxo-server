import {
    Committee,
    DealingInput,
    DealingProgram,
    DealingProof,
    DealingSecrets,
} from '@auxo-dev/dkg';
import { Field, PrivateKey, setBackend } from 'o1js';
import { ProofVerifier } from '../src/submissions/verifier';

/**
 * Other tests do not verify proofs
 */
it('Should only accept correct proofs', async () => {
    setBackend('native');
    const verifier = new ProofVerifier();
    const { verificationKey } = await DealingProgram.compile();
    const member = PrivateKey.random();
    const committee = Committee.fromKeys(1, [member.toPublicKey().toGroup()]);
    const { proof } = await DealingProgram.deal(
        new DealingInput({
            session: Field(5),
            committeeHash: committee.hash(),
            dealer: Field(0),
        }),
        committee,
        DealingSecrets.random(member.s),
    );
    const json = JSON.stringify(proof.toJSON());
    const read = (change: (json: ReturnType<typeof proof.toJSON>) => void) => {
        const copy = JSON.parse(json);
        change(copy);
        return DealingProof.fromJSON(copy) as Promise<DealingProof>;
    };
    const correct = await read(() => undefined);
    await expect(verifier.verify(correct)).rejects.toThrow('not compiled');
    verifier.setKey(verificationKey);
    expect(await verifier.verify(correct)).toBe(true);
    let forged = await read((e) => (e.publicInput[2] = '1'));
    expect(await verifier.verify(forged)).toBe(false);
    forged = await read((e) => (e.publicOutput[0] = '1'));
    expect(await verifier.verify(forged)).toBe(false);
});
