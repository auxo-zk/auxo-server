/**
 * Limits of the contracts, which @auxo-dev/dkg does not export. A test
 * compares them with the size of a dealing.
 */
export const BATCH_SIZE = 7;
export const MAX_MEMBERS = 20;
export const MAX_THRESHOLD = 15;

/**
 * Slots that a submission needs until it is included, about 5 minutes
 */
export const SUBMISSION_MARGIN = 3;
