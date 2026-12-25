import {
    DealingSubmission,
    DealingSubmissionJSON,
    ResponseSubmission,
    ResponseSubmissionJSON,
} from '@auxo-dev/dkg';
import { Field } from 'o1js';
import { Config } from '../config/config';
import { SUBMISSION_MARGIN } from '../constants';
import { ServiceError } from '../errors';
import { Indexer } from '../indexer/indexer';
import { SubmissionDocument } from '../store/store';

export type Kind = SubmissionDocument['kind'];

/**
 * What a submission is for. Only one is needed for each place.
 */
export type Place = Pick<
    SubmissionDocument,
    'kind' | 'address' | 'scope' | 'position' | 'chunk'
>;

export type Checked =
    | { place: Place; kind: 'dealing'; submission: DealingSubmission }
    | { place: Place; kind: 'response'; submission: ResponseSubmission };

/**
 * All checks of a submission before its proof is verified
 */
export class Checks {
    constructor(
        private readonly config: Config,
        private readonly indexer: Indexer,
    ) {}

    /**
     * Checks that do not need the body
     */
    requireOpen(kind: Kind, address: string) {
        const { indexer, config } = this;
        const entry =
            kind === 'dealing'
                ? indexer.getCommittee(address)
                : indexer.getRequest(address);
        if (!config.isServed(address))
            throw new ServiceError(
                'NOT_SERVED',
                'This server does not serve this contract',
            );
        indexer.requireSynced(entry);
        const isOpen =
            'dealers' in entry
                ? entry.state.phase === 'OPEN'
                : entry.state.isOpen;
        if (!isOpen)
            throw new ServiceError('NOT_OPEN', 'No submissions are accepted');
        if (indexer.slot + SUBMISSION_MARGIN > entry.state.deadline)
            throw new ServiceError('NOT_OPEN', 'The deadline is too close');
    }

    async check(kind: Kind, address: string, body: unknown): Promise<Checked> {
        this.requireOpen(kind, address);
        const checked =
            kind === 'dealing'
                ? await this.checkDealing(address, body)
                : await this.checkResponse(address, body);
        if (this.isIncluded(checked.place))
            throw new ServiceError('DUPLICATE', 'It is already included');
        return checked;
    }

    /**
     * Whether the network has a submission for this place
     */
    isIncluded({ kind, address, scope, position, chunk }: Place): boolean {
        const { committees, requests } = this.indexer;
        if (kind === 'dealing') {
            const entry = committees.get(address);
            return (
                entry?.sessions[entry.state.session] === scope &&
                entry.dealers.has(position)
            );
        }
        const entry = requests.get(address);
        return (
            `${entry?.state.count}` === scope &&
            !!entry?.responses.get(chunk)?.has(position)
        );
    }

    /**
     * Whether its batch or request is still open
     */
    isCurrent({
        kind,
        address,
        scope,
    }: Pick<Place, 'kind' | 'address' | 'scope'>): boolean {
        if (kind === 'dealing') {
            const entry = this.indexer.committees.get(address);
            return (
                entry?.state.phase === 'OPEN' &&
                entry.sessions[entry.state.session] === scope
            );
        }
        const entry = this.indexer.requests.get(address);
        return !!entry?.state.isOpen && `${entry.state.count}` === scope;
    }

    private async checkDealing(
        address: string,
        body: unknown,
    ): Promise<Checked> {
        const submission = await parse(() =>
            DealingSubmission.fromJSON(body as DealingSubmissionJSON),
        );
        requireAddress(submission, address);
        const { state, sessions } = this.indexer.getCommittee(address);
        const { dealing, proof } = submission;
        const { publicInput: input, publicOutput } = proof;
        const session = sessions[state.session];
        requireEqual('session', dealing.session, session, input.session);
        requireEqual(
            'committee',
            dealing.committeeHash,
            state.committeeHash!,
            input.committeeHash,
        );
        requireEqual('dealer', dealing.dealer, `${input.dealer}`);
        requireEqual('dealing', dealing.hash(), `${publicOutput}`);
        const members = await this.indexer.getMembers(state.committeeHash);
        const position = toIndex(dealing.dealer, Number(members?.N ?? 0));
        return {
            kind: 'dealing',
            submission,
            place: {
                kind: 'dealing',
                address,
                scope: session,
                position,
                chunk: 0,
            },
        };
    }

    private async checkResponse(
        address: string,
        body: unknown,
    ): Promise<Checked> {
        const submission = await parse(() =>
            ResponseSubmission.fromJSON(body as ResponseSubmissionJSON),
        );
        requireAddress(submission, address);
        const { state } = this.indexer.getRequest(address);
        const { points, proof } = submission;
        const { publicInput: input, publicOutput } = proof;
        const { tally } = state;
        requireEqual('tally', input.tally, `${tally.hash(submission.address)}`);
        requireEqual('points', input.encryptedR, `${tally.encryptedR}`);
        requireEqual('key', input.keyRoot, `${state.keyRoot}`);
        requireEqual('key', input.keyEntry, `${state.keyEntry}`);
        requireEqual('response', points.hash(), `${publicOutput}`);
        const committee = this.indexer.getCommittee(state.committee);
        const { batch } = this.indexer.getBatchOf(committee, Number(tally.key));
        const members = await this.indexer.getMembers(batch?.committeeHash);
        return {
            kind: 'response',
            submission,
            place: {
                kind: 'response',
                address,
                scope: `${state.count}`,
                position: toIndex(input.member, Number(members?.N ?? 0)),
                chunk: toIndex(input.chunk, Number(tally.chunks)),
            },
        };
    }
}

async function parse<T>(read: () => Promise<T>): Promise<T> {
    try {
        return await read();
    } catch {
        throw new ServiceError('INVALID', 'The body can not be read');
    }
}

function requireAddress(
    submission: { address: { toBase58(): string } },
    address: string,
) {
    if (submission.address.toBase58() !== address)
        throw new ServiceError('INVALID', 'Incorrect address');
}

function requireEqual(name: string, actual: Field, ...others: unknown[]) {
    if (others.some((e) => `${e}` !== `${actual}`))
        throw new ServiceError('INVALID', `Incorrect ${name}`);
}

function toIndex(value: Field, length: number): number {
    if (value.toBigInt() >= BigInt(length))
        throw new ServiceError('INVALID', 'Incorrect position');
    return Number(value);
}
