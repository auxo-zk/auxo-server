import { join } from 'path';
import { CombinationPool } from '../src/workers/combination-pool';

const FILE = join(__dirname, 'helpers', 'pool-process.js');

describe('CombinationPool', () => {
    let pool: CombinationPool;

    afterEach(() => pool.stop());

    it('Should finish more jobs than it has processes', async () => {
        pool = new CombinationPool(2, FILE);
        const jobs = ['a', 'b', 'c', 'd', 'e'];
        expect(await Promise.all(jobs.map(pool.run))).toEqual(
            jobs.map((e) => `${e}!`),
        );
    });

    it('Should report failed jobs and continue', async () => {
        pool = new CombinationPool(1, FILE);
        const failed = pool.run('fail');
        const next = pool.run('a');
        await expect(failed).rejects.toThrow('Failed');
        expect(await next).toBe('a!');
    });

    it('Should give the job of a crashed process to another', async () => {
        pool = new CombinationPool(2, FILE);
        const other = pool.run('a');
        expect(await other).toBe('a!');
        // The first process has had a job, so only the second one crashes
        const results = [pool.run('b'), pool.run('crash')];
        expect(await Promise.all(results)).toEqual(['b!', 'crash!']);
    });

    it('Should not wait forever without processes', async () => {
        pool = new CombinationPool(1, FILE);
        await expect(pool.run('crash')).rejects.toThrow('stopped');
        await expect(pool.run('a')).rejects.toThrow('No workers');
    });
});
