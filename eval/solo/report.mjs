// How long a teammate's report is. Counted here, because a model that is asked to count words is often far off.

export const MOST_WORDS = 250;

/**
 * The words that the user has to read. Quoted lines (>) do not count: they are drafts to pass on, such as the
 * replies to customers that some tasks ask for, or text the user already knows.
 */
export function countWords(report) {
  const own = report.split('\n').filter((line) => !/^\s*>/.test(line)).join('\n');
  // The bars between the cells of a table separate words too.
  return own.split(/[\s|]+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}
