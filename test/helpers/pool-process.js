/**
 * Replaces combination.js: jobs are commands
 */
let jobs = 0;
process.on('message', (job) => {
    jobs++;
    if (job === 'fail') process.send({ error: 'Failed' });
    else if (job === 'crash' && jobs === 1) process.exit(1);
    else setTimeout(() => process.send({ result: `${job}!` }), 10);
});
process.on('disconnect', () => process.exit());
