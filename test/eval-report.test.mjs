import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countWords, LONGEST_PART, LONGEST_WORK, workOf } from '../eval/solo/report.mjs';

test('only words count, not markup', () => {
  assert.equal(countWords(''), 0);
  assert.equal(countWords('## Done\n\n- **All 6 tests** pass - see `stats.py`.\n\n---\n'), 7);
  assert.equal(countWords('Größe: 3 Stück'), 3);
});

test('the cells of a table count as words', () => {
  assert.equal(countWords('| Region | Total |\n|---|---|\n|North|33,773.67|'), 4);
});

test('drafts to pass on do not count', () => {
  assert.equal(countWords('Send this:\n\n> Dear Joana, you are right.\n  > It is fixed.\n\nThen pay her.'), 5);
});

const call = (command) => ({ role: 'tool_call', name: 'shell', content: command });
const result = (content) => ({ role: 'tool_result', content });

test('the work has the commands and their output, not what the teammate says', () => {
  const work = workOf([{ role: 'user', content: 'the task' }, { role: 'assistant', content: 'I tried 40 errors.' }, call('python3 -m unittest'), result('[done] Ran 6 tests')]);
  assert.equal(work, '> shell python3 -m unittest\n[done] Ran 6 tests');
  assert.equal(workOf([{ role: 'user', content: 'the task' }]), '');
});

test('a long output keeps its start and its end, and says what is missing', () => {
  const work = workOf([call('make'), result(`first ${'x'.repeat(LONGEST_PART)} last`)]);
  assert.match(work, /first x+\n\[\.\.\. 11 characters left out \.\.\.\]\nx+ last$/);
});

test('a long run is shortened as a whole and keeps every command', () => {
  const work = workOf(Array.from({ length: 40 }, (_, i) => [call(`step-${i};`), result('x'.repeat(5000))]).flat());
  assert.ok(work.length <= LONGEST_WORK);
  for (let i = 0; i < 40; i++) assert.ok(work.includes(`> shell step-${i};`));
});
