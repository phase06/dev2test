import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Budget, costOfCall, costOfRows, spentBy } from '../eval/solo/budget.mjs';

test('one after the other, each case may use what is left', () => {
  const b = new Budget({ limit: 3, workers: 1 });
  const first = b.start(3);
  assert.equal(b.allowance(first), 3);
  b.charge(first, 0.4);
  assert.equal(b.end(first), 0.4);
  assert.equal(b.allowance(b.start(2)), 2.6);
});

test('cases side by side never get more than the limit together', () => {
  const b = new Budget({ limit: 3, workers: 3 });
  const bills = [b.start(5), b.start(4), b.start(3)];
  assert.deepEqual(bills.map((x) => b.allowance(x)), [1, 1, 1]);
  b.charge(bills[0], 0.25);
  b.end(bills[0]);
  assert.equal(b.allowance(b.start(2)), 0.75);
});

test('the last cases share everything that is left', () => {
  const b = new Budget({ limit: 3, workers: 4 });
  assert.equal(b.allowance(b.start(1)), 3);
});

test('no case starts with too little left, also after earlier runs and after going over', () => {
  assert.equal(new Budget({ limit: 3, spent: 2.95, workers: 1 }).start(1), null);
  const b = new Budget({ limit: 1, workers: 1 });
  const bill = b.start(2);
  b.charge(bill, 1.8);
  assert.equal(b.allowance(bill), null);
  assert.equal(b.end(bill), 1.8);
  assert.equal(b.start(1), null);
});

test('a limit too small for every worker still runs some cases', () => {
  const b = new Budget({ limit: 0.25, workers: 4 });
  const shares = Array.from({ length: 4 }, () => b.start(8)).map((x) => x && b.allowance(x));
  assert.deepEqual(shares, [null, null, 0.12, 0.13]);
});

test('a retry only gets the rest of its share', () => {
  const b = new Budget({ limit: 1, workers: 1 });
  const bill = b.start(1);
  b.charge(bill, 0.3);
  assert.equal(b.allowance(bill), 0.7);
});

test('an unknown cost counts as the whole share, and stays unknown without a limit', () => {
  const b = new Budget({ limit: 1, workers: 2 });
  const bill = b.start(2);
  b.charge(bill, undefined);
  assert.equal(b.end(bill), 0.5);
  assert.equal(b.spent, 0.5);
  const free = new Budget({ workers: 1 });
  const open = free.start(1);
  assert.equal(free.allowance(open), undefined);
  free.charge(open, undefined);
  assert.equal(free.end(open), undefined);
});

test('a teammate that is still working keeps its share', () => {
  const b = new Budget({ limit: 2, workers: 2 });
  const bill = b.start(4);
  bill.running = true;
  assert.equal(b.end(bill), 1);
  assert.equal(b.allowance(b.start(3)), 1);
  assert.equal(b.start(2), null);
});

test('costs are read from rows, the runtime and the judge', () => {
  assert.equal(costOfRows([]), 0);
  assert.equal(costOfRows([{ cost_usd: 1 }, { cost_usd: 0.5 }]), 1.5);
  assert.equal(costOfRows([{ cost_usd: 1 }, {}]), undefined);
  assert.equal(spentBy({ total: 0.2, unpriced: {} }), 0.2);
  assert.equal(spentBy({ total: 0.2, unpriced: { x: 5 } }), undefined);
  assert.equal(spentBy({ total: 0.2, unpriced: {}, unmetered: { x: 1 } }), undefined);
  const price = { input: 1, output: 5, long: { over: 1000, input: 2, output: 10 } };
  assert.equal(costOfCall(price, { input_tokens: 1000, output_tokens: 100 }), 0.0015);
  assert.equal(costOfCall(price, { input_tokens: 1001, output_tokens: 0 }), 0.002002);
  assert.equal(costOfCall(price, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 100, cache_creation_input_tokens: 80 }), 0.00011);
  assert.equal(costOfCall(undefined, { input_tokens: 1, output_tokens: 1 }), undefined);
});
