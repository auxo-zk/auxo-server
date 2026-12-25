import { CombinationProgram, runCombinationJob } from '@auxo-dev/dkg';
import { setBackend } from 'o1js';

/**
 * Process started by the decryption worker, which proves one job at a time
 */
setBackend('native');
const compiled = CombinationProgram.compile();
// Reported by the first job
compiled.catch(() => undefined);

process.on('message', async (job: string) => {
    try {
        await compiled;
        process.send!({ result: await runCombinationJob(job) });
    } catch (error) {
        process.send!({ error: String(error) });
    }
});
// Do not continue without the server
process.on('disconnect', () => process.exit());
