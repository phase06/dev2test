// Keeps a run of the eval within a cost limit. Every case gets a share of what is left before it starts, and Crew
// stops its teammate there. Crew checks before each reply, so a teammate can go over its share by one reply.

/** With less than this left, no case is started: it would be stopped half-way and paid for nothing. */
export const SMALLEST_SHARE = 0.1;

const rest = (bill) => Math.max(0, (bill.share ?? 0) - bill.usd);
// Crew keeps limits in cents and takes 0 as "no limit".
const cents = (usd) => Math.floor(usd * 100 + 1e-6) / 100;

export class Budget {
  #open = new Set();

  /** limit in USD or undefined, what earlier runs of this pass spent, and how many cases run side by side. */
  constructor({ limit, spent = 0, workers = 1 }) {
    Object.assign(this, { limit, spent, workers });
  }

  /** A bill for the next case, or null when too little is left; that worker then ends. `left` counts this case too. */
  start(left) {
    const bill = { usd: 0, share: undefined, running: false, unknown: false };
    if (this.limit !== undefined) {
      const held = [...this.#open].reduce((sum, b) => sum + rest(b), 0);
      const slots = Math.max(1, Math.min(this.workers - this.#open.size, left));
      bill.share = cents((this.limit - this.spent - held) / slots);
      if (bill.share < SMALLEST_SHARE) {
        this.workers--;
        return null;
      }
    }
    this.#open.add(bill);
    return bill;
  }

  /** The limit for a teammate working on this bill. Undefined: none. Null: nothing left, for example after a retry. */
  allowance(bill) {
    if (bill.share === undefined) return undefined;
    return cents(rest(bill)) || null;
  }

  /** Adds a cost. When it is not known (undefined), the whole share counts as spent. */
  charge(bill, usd) {
    if (usd === undefined) bill.unknown = true;
    const cost = usd ?? rest(bill);
    bill.usd += cost;
    this.spent += cost;
  }

  /** What the case cost, for its row. Undefined when that is not known and no limit gives an upper bound. */
  end(bill) {
    // A teammate that is still working keeps its share.
    if (!bill.running) this.#open.delete(bill);
    if (bill.share === undefined && (bill.unknown || bill.running)) return undefined;
    return Number((bill.usd + (bill.running ? rest(bill) : 0)).toFixed(6));
  }
}

/** What the rows of earlier runs cost together. Undefined when one of them does not say. */
export function costOfRows(rows) {
  return rows.every((r) => Number.isFinite(r.cost_usd)) ? rows.reduce((sum, r) => sum + r.cost_usd, 0) : undefined;
}

/** What a runtime spent, from its GET /api/spend. Undefined when it could not price or measure every reply. */
export function spentBy({ total, unpriced = {}, unmetered = {} }) {
  return Object.keys(unpriced).length || Object.keys(unmetered).length ? undefined : total;
}

/** What one call to the Claude API cost. `price` is from Crew's own list, USD per million tokens. */
export function costOfCall(price, usage) {
  if (!price || !usage) return undefined;
  const { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write } = usage;
  const p = price.long && input + (read ?? 0) + (write ?? 0) > price.long.over ? price.long : price;
  return (input * p.input + output * p.output + (read ?? 0) * (p.cacheRead ?? p.input * 0.1) + (write ?? 0) * (p.cacheWrite ?? p.input * 1.25)) / 1e6;
}
