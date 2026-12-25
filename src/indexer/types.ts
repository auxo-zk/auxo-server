import {
    BatchRecord,
    Collection,
    CommitteeContract,
    CommitteeSettings,
    CommitteeStorage,
    KeyTree,
    RequestContract,
    RequestRecord,
    RequestStorage,
    RequesterContract,
    ReservationRecord,
    Tally,
} from '@auxo-dev/dkg';
import { Field, PublicKey } from 'o1js';
import { ActionLog } from '../chain/action-log';

export type Phase = 'IDLE' | 'OPEN' | 'CLOSED';

export type CommitteeState = {
    // Undefined if settings are locked
    owner?: string;
    settings: CommitteeSettings;
    // Undefined if it was never set
    committeeHash?: string;
    phase: Phase;
    session: number;
    deadline: number;
    cursor: Field;
    batchCount: number;
    batchesRoot: Field;
    reservedKeys: number;
    reservationsRoot: Field;
};

export type FinalizedBatch = {
    record: BatchRecord;
    committeeHash: string;
    // Number of its session
    session: number;
    // Missing until the worker for keys has derived them
    keys?: KeyTree;
};

export type CommitteeEntry = {
    address: PublicKey;
    contract: CommitteeContract;
    state: CommitteeState;
    // Whether everything below matches the state
    isSynced: boolean;
    // Version of the state that events were read for
    version?: string;
    storage: CommitteeStorage;
    batches: FinalizedBatch[];
    reservations: ReservationRecord[];
    aborted: { session: number; slot: number }[];
    // Hashes of all sessions until now, by number
    sessions: string[];
    // Actions of the current batch
    log: ActionLog;
    dealers: Set<number>;
};

export type RequestState = {
    requester: PublicKey;
    slot: number;
    committee: string;
    window: number;
    recordsRoot: Field;
    count: Field;
    isOpen: boolean;
    tally: Tally;
    keyRoot: Field;
    keyEntry: Field;
    threshold: number;
    deadline: number;
    expiry: number;
};

export type RequesterPhase = 'IDLE' | 'COLLECTING' | 'STOPPED' | 'PUBLISHED';

/**
 * State of a standard RequesterContract
 */
export type RequesterEntry = {
    contract: RequesterContract;
    minimumEntries: number;
    phase: RequesterPhase;
    // Hash of the current collection
    collection: string;
    tally: Field;
    // All collections, by key
    collections: Map<number, Collection>;
};

export type FinishedRequest = { record: RequestRecord; values?: bigint[] };

export type RequestEntry = {
    address: PublicKey;
    contract: RequestContract;
    state: RequestState;
    isSynced: boolean;
    version?: string;
    storage: RequestStorage;
    // Tallies of all requests, by number
    tallies: Map<string, Tally>;
    // By key
    finished: Map<number, FinishedRequest>;
    log: ActionLog;
    // Members that have responded to the latest request, by chunk
    responses: Map<number, Set<number>>;
    // Undefined if it is another kind of contract
    requester?: RequesterEntry;
};
