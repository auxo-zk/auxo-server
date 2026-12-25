import { Chain } from './chain/chain';
import { Config } from './config/config';
import { Indexer } from './indexer/indexer';
import { Store } from './store/store';
import { Checks } from './submissions/checks';
import { Submissions } from './submissions/submissions';
import { ProofVerifier } from './submissions/verifier';
import { Services } from './workers/worker';

/**
 * Connect to the network and the database. Every process needs all of it.
 */
export async function createServices(
    config = new Config(),
    chain = new Chain(config),
    verifier = new ProofVerifier(),
): Promise<Services> {
    chain.connect();
    const store = new Store(config);
    await store.connect();
    const indexer = new Indexer(config, chain, store);
    const checks = new Checks(config, indexer);
    const submissions = new Submissions(store, checks);
    return { config, chain, store, indexer, checks, submissions, verifier };
}
