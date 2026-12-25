import 'dotenv/config';
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { setBackend } from 'o1js';
import { WORKERS, WorkerName } from './config/config';
import { createServices } from './services';
import { BatchesWorker } from './workers/batches.worker';
import { DecryptionWorker } from './workers/decryption.worker';
import { KeysWorker } from './workers/keys.worker';
import { RequestsWorker } from './workers/requests.worker';
import { TotalsWorker } from './workers/totals.worker';

const CLASSES = {
    batches: BatchesWorker,
    keys: KeysWorker,
    totals: TotalsWorker,
    requests: RequestsWorker,
    decryption: DecryptionWorker,
};

/**
 * One kind of jobs, because o1js can not prove concurrently in a process.
 * Usage: node dist/worker <name>
 */
async function main() {
    const name = process.argv[2] as WorkerName;
    if (!WORKERS.includes(name))
        throw new Error(`Usage: worker <${WORKERS.join('|')}>`);
    setBackend('native');
    const logger = new Logger(name);
    const services = await createServices();
    // Fail now instead of at the first transaction
    if (name !== 'keys') services.config.getFeePayer(name);
    const worker = new CLASSES[name](services);
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
        process.once(signal, () => {
            logger.log('Stopping after the current job');
            worker.stop();
        });
    logger.log('Compiling');
    await worker.compile();
    logger.log('Ready');
    await worker.run();
    await services.store.close();
    process.exit(0);
}

main().catch((error) => {
    console.error(String(error));
    process.exit(1);
});
