/**
 * What the page shares with the Trick Room counter (combo.ts, which runs in the worker), without loading it: its plans'
 * key, and when one of theirs counts as a setter.
 */

/** One of theirs is a setter with Trick Room on this share of its sets (or seen): the banner's (watch.ts) and the counter's. */
export const TR_SETTER_MIN = 0.05;

/** Plans by two of yours: "a,b", the lower slot first. */
export const pairKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
