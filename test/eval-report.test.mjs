import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countWords } from '../eval/solo/report.mjs';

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
