// What the judge does not have to work out itself: how long a report is, because a model that is asked to count words
// is often far off, and what the teammate did, so that the judge can compare the report with it.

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

/** The most characters of one command or its output, and of all of them together. Real runs stay far below both. */
export const LONGEST_PART = 12_000;
export const LONGEST_WORK = 60_000;

/** The middle goes: a command starts with what it does, and its output ends with the result. */
function shorten(text, most) {
  if (text.length <= most) return text;
  const half = Math.floor(most / 2);
  return `${text.slice(0, half)}\n[... ${text.length - 2 * half} characters left out ...]\n${text.slice(-half)}`;
}

/** The commands and other tools that a teammate used, with their results, in order. Takes the runner's transcript. */
export function workOf(transcript) {
  const steps = transcript.filter((t) => t.role === 'tool_call' || t.role === 'tool_result');
  const write = (most) => steps.map((t) => `${t.role === 'tool_call' ? `> ${t.name} ` : ''}${shorten(t.content, most)}`).join('\n');
  let most = LONGEST_PART;
  while (most > 100 && write(most).length > LONGEST_WORK) most = Math.floor(most / 2);
  return write(most);
}
