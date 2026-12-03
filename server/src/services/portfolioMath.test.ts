import { describe, it, expect } from 'vitest';
import type { Transaction } from '../../../shared/types.js';
import { cashDelta, computeCashBalance, computeHoldings, negativeShareViolation, PortfolioAccumulator, externalCashFlow, timeWeightedReturnSeries, splitRatio } from './portfolioMath';

let nextId = 1;
function tx(partial: Partial<Transaction>): Transaction {
  return {
    id: nextId++,
    portfolio_id: 1,
    type: 'buy',
    ticker: null,
    shares: null,
    price: null,
    amount: null,
    split_to: null,
    split_from: null,
    date: '2024-01-01',
    created_at: '',
    ...partial,
  } as Transaction;
}

describe('cashDelta', () => {
  it('is negative cost for a buy', () => {
    expect(cashDelta(tx({ type: 'buy', shares: 10, price: 5 }))).toBe(-50);
  });
  it('is positive proceeds for a sell', () => {
    expect(cashDelta(tx({ type: 'sell', shares: 10, price: 5 }))).toBe(50);
  });
  it('adds for deposit and dividend', () => {
    expect(cashDelta(tx({ type: 'deposit', amount: 100 }))).toBe(100);
    expect(cashDelta(tx({ type: 'dividend', amount: 7 }))).toBe(7);
  });
  it('subtracts for withdrawal', () => {
    expect(cashDelta(tx({ type: 'withdrawal', amount: 30 }))).toBe(-30);
  });
});

describe('computeCashBalance', () => {
  it('sums all deltas', () => {
    const txs = [
      tx({ type: 'deposit', amount: 1000, date: '2024-01-01' }),
      tx({ type: 'buy', shares: 10, price: 20, date: '2024-01-02' }),
      tx({ type: 'dividend', amount: 5, date: '2024-01-03' }),
      tx({ type: 'sell', shares: 4, price: 25, date: '2024-01-04' }),
    ];
    // 1000 - 200 + 5 + 100
    expect(computeCashBalance(txs)).toBe(905);
  });
  it('respects the asOf date (inclusive)', () => {
    const txs = [
      tx({ type: 'deposit', amount: 1000, date: '2024-01-01' }),
      tx({ type: 'buy', shares: 10, price: 20, date: '2024-01-05' }),
    ];
    expect(computeCashBalance(txs, '2024-01-03')).toBe(1000);
    expect(computeCashBalance(txs, '2024-01-05')).toBe(800);
  });
  it('can go negative', () => {
    expect(computeCashBalance([tx({ type: 'buy', shares: 1, price: 10 })])).toBe(-10);
  });
});

describe('computeHoldings', () => {
  it('aggregates buys and sells into positions, ignoring cash entries', () => {
    const txs = [
      tx({ type: 'deposit', amount: 1000, date: '2024-01-01' }),
      tx({ type: 'buy', ticker: 'AAPL', shares: 10, price: 100, date: '2024-01-02' }),
      tx({ type: 'buy', ticker: 'AAPL', shares: 10, price: 120, date: '2024-01-03' }),
      tx({ type: 'sell', ticker: 'AAPL', shares: 5, price: 130, date: '2024-01-04' }),
      tx({ type: 'dividend', ticker: 'AAPL', amount: 12, date: '2024-01-05' }),
    ];
    const holdings = computeHoldings(txs);
    expect(holdings).toHaveLength(1);
    const aapl = holdings[0];
    expect(aapl.ticker).toBe('AAPL');
    expect(aapl.shares).toBe(15);
    // cost basis: 2200 total, sell removes 5 * (2200/20)=550 -> 1650
    expect(aapl.totalCost).toBeCloseTo(1650);
    expect(aapl.avgCost).toBeCloseTo(110);
    expect(aapl.currentPrice).toBeNull();
  });

  it('drops fully-sold positions', () => {
    const txs = [
      tx({ type: 'buy', ticker: 'MSFT', shares: 5, price: 10, date: '2024-01-01' }),
      tx({ type: 'sell', ticker: 'MSFT', shares: 5, price: 12, date: '2024-01-02' }),
    ];
    expect(computeHoldings(txs)).toHaveLength(0);
  });
});

describe('negativeShareViolation', () => {
  it('returns null when balances stay non-negative', () => {
    const trades = [
      tx({ type: 'buy', ticker: 'AAPL', shares: 10, date: '2024-01-01' }),
      tx({ type: 'sell', ticker: 'AAPL', shares: 10, date: '2024-01-02' }),
    ];
    expect(negativeShareViolation(trades)).toBeNull();
  });

  it('flags a sell that exceeds holdings', () => {
    const trades = [
      tx({ type: 'buy', ticker: 'AAPL', shares: 5, date: '2024-01-01' }),
      tx({ type: 'sell', ticker: 'AAPL', shares: 8, date: '2024-01-02' }),
    ];
    const v = negativeShareViolation(trades);
    expect(v).not.toBeNull();
    expect(v?.ticker).toBe('AAPL');
    expect(v?.date).toBe('2024-01-02');
    expect(v?.balance).toBeCloseTo(-3);
  });

  it('ignores cash transactions', () => {
    const trades = [
      tx({ type: 'withdrawal', amount: 9999, date: '2024-01-01' }),
      tx({ type: 'buy', ticker: 'AAPL', shares: 1, date: '2024-01-02' }),
    ];
    expect(negativeShareViolation(trades)).toBeNull();
  });
});

describe('PortfolioAccumulator', () => {
  it('values priced securities plus cash as of each date (inclusive)', () => {
    const acc = new PortfolioAccumulator([
      tx({ type: 'deposit', amount: 1000, date: '2024-01-01' }),
      tx({ type: 'buy', ticker: 'AAPL', shares: 5, price: 100, date: '2024-01-02' }),
      tx({ type: 'sell', ticker: 'AAPL', shares: 2, price: 110, date: '2024-01-05' }),
    ]);
    const prices = new Map([['AAPL', 120]]);
    expect(acc.advanceTo('2024-01-01', prices).value).toBe(1000);
    // cash: 1000 - 500 = 500; securities: 5 * 120 = 600
    expect(acc.advanceTo('2024-01-02', prices).value).toBe(1100);
    expect(acc.advanceTo('2024-01-03', prices).value).toBe(1100);
    // cash: 500 + 220 = 720; securities: 3 * 120 = 360
    expect(acc.advanceTo('2024-01-05', prices).value).toBe(1080);
  });

  it('skips securities with no known price but still counts cash', () => {
    const acc = new PortfolioAccumulator([
      tx({ type: 'deposit', amount: 200, date: '2024-01-01' }),
      tx({ type: 'buy', ticker: 'XYZ', shares: 1, price: 50, date: '2024-01-02' }),
    ]);
    // securities unpriced -> 0; cash: 200 - 50 = 150
    expect(acc.advanceTo('2024-01-02', new Map()).value).toBe(150);
  });

  it('reports external flow only on the day it occurs', () => {
    const acc = new PortfolioAccumulator([
      tx({ type: 'deposit', amount: 1000, date: '2024-01-01' }),
      tx({ type: 'dividend', amount: 5, date: '2024-01-02' }),
      tx({ type: 'withdrawal', amount: 300, date: '2024-01-02' }),
    ]);
    const prices = new Map<string, number>();
    expect(acc.advanceTo('2024-01-01', prices).flow).toBe(1000);
    expect(acc.advanceTo('2024-01-02', prices).flow).toBe(-300);
    expect(acc.advanceTo('2024-01-03', prices).flow).toBe(0);
  });

  it('applies transactions dated before the first requested date without reporting their flow', () => {
    const acc = new PortfolioAccumulator([tx({ type: 'deposit', amount: 1000, date: '2023-12-01' })]);
    expect(acc.advanceTo('2024-01-01', new Map())).toEqual({ value: 1000, flow: 0, hasActivity: true });
  });

  it('has no activity before the first transaction', () => {
    const acc = new PortfolioAccumulator([tx({ type: 'deposit', amount: 1000, date: '2024-01-05' })]);
    expect(acc.advanceTo('2024-01-01', new Map())).toEqual({ value: 0, flow: 0, hasActivity: false });
    expect(acc.advanceTo('2024-01-05', new Map()).hasActivity).toBe(true);
  });

  it('does not depend on the input order of transactions', () => {
    const acc = new PortfolioAccumulator([
      tx({ type: 'buy', ticker: 'AAPL', shares: 5, price: 100, date: '2024-01-03' }),
      tx({ type: 'deposit', amount: 1000, date: '2024-01-01' }),
    ]);
    const prices = new Map([['AAPL', 100]]);
    expect(acc.advanceTo('2024-01-01', prices)).toEqual({ value: 1000, flow: 1000, hasActivity: true });
    expect(acc.advanceTo('2024-01-03', prices).value).toBe(1000);
  });

  it('does not round values', () => {
    const acc = new PortfolioAccumulator([
      tx({ type: 'deposit', amount: 1, date: '2024-01-01' }),
      tx({ type: 'buy', ticker: 'AAPL', shares: 0.001, price: 1000, date: '2024-01-01' }),
    ]);
    expect(acc.advanceTo('2024-01-01', new Map([['AAPL', 1001.234]])).value).toBeCloseTo(1.001234, 9);
  });

  it('ignores fully sold positions', () => {
    const acc = new PortfolioAccumulator([
      tx({ type: 'buy', ticker: 'AAPL', shares: 0.3, price: 10, date: '2024-01-01' }),
      tx({ type: 'sell', ticker: 'AAPL', shares: 0.1, price: 10, date: '2024-01-02' }),
      tx({ type: 'sell', ticker: 'AAPL', shares: 0.2, price: 10, date: '2024-01-02' }),
    ]);
    expect(acc.advanceTo('2024-01-02', new Map([['AAPL', 1e12]])).value).toBeCloseTo(0, 6);
  });

  it('throws if dates go backwards', () => {
    const acc = new PortfolioAccumulator([]);
    acc.advanceTo('2024-01-02', new Map());
    expect(() => acc.advanceTo('2024-01-01', new Map())).toThrow(/ascend/);
  });
});

describe('externalCashFlow', () => {
  it('is the positive amount for a deposit', () => {
    expect(externalCashFlow(tx({ type: 'deposit', amount: 100 }))).toBe(100);
  });
  it('is the negative amount for a withdrawal', () => {
    expect(externalCashFlow(tx({ type: 'withdrawal', amount: 30 }))).toBe(-30);
  });
  it('is zero for a dividend (counts as return, not an external flow)', () => {
    expect(externalCashFlow(tx({ type: 'dividend', amount: 7 }))).toBe(0);
  });
  it('is zero for buys and sells (internal cash<->shares swaps)', () => {
    expect(externalCashFlow(tx({ type: 'buy', shares: 10, price: 5 }))).toBe(0);
    expect(externalCashFlow(tx({ type: 'sell', shares: 10, price: 5 }))).toBe(0);
  });
});

describe('timeWeightedReturnSeries', () => {
  it('is flat at 0% when the market does not move', () => {
    const out = timeWeightedReturnSeries([
      { date: 'd1', value: 100, flow: 100 },
      { date: 'd2', value: 100, flow: 0 },
      { date: 'd3', value: 100, flow: 0 },
    ]);
    expect(out.map((p) => p.growthPct)).toEqual([0, 0, 0]);
  });

  it('does not jump when a deposit arrives', () => {
    const out = timeWeightedReturnSeries([
      { date: 'd1', value: 100, flow: 100 }, // baseline
      { date: 'd2', value: 110, flow: 0 },   // +10% market
      { date: 'd3', value: 210, flow: 100 }, // +100 deposit, no market move
      { date: 'd4', value: 231, flow: 0 },   // +10% on 210
    ]);
    expect(out[0].growthPct).toBeCloseTo(0);
    expect(out[1].growthPct).toBeCloseTo(10);
    expect(out[2].growthPct).toBeCloseTo(10); // deposit did not move the line
    expect(out[3].growthPct).toBeCloseTo(21);
  });

  it('counts a dividend as growth', () => {
    const out = timeWeightedReturnSeries([
      { date: 'd1', value: 100, flow: 100 },
      { date: 'd2', value: 105, flow: 0 }, // +5 dividend lands in value, flow=0
    ]);
    expect(out[1].growthPct).toBeCloseTo(5);
  });

  it('does not drop when a withdrawal is taken', () => {
    const out = timeWeightedReturnSeries([
      { date: 'd1', value: 100, flow: 100 },
      { date: 'd2', value: 50, flow: -50 }, // withdraw 50, no market move
      { date: 'd3', value: 55, flow: 0 },   // +10% on remaining 50
    ]);
    expect(out[1].growthPct).toBeCloseTo(0);
    expect(out[2].growthPct).toBeCloseTo(10);
  });

  it('handles emptying then re-funding the account without dividing by zero', () => {
    const out = timeWeightedReturnSeries([
      { date: 'd1', value: 100, flow: 100 },
      { date: 'd2', value: 0, flow: -100 }, // withdraw everything
      { date: 'd3', value: 50, flow: 50 },  // re-fund
      { date: 'd4', value: 60, flow: 0 },   // +20% on 50
    ]);
    expect(out.map((p) => p.growthPct)).toEqual([0, 0, 0, expect.closeTo(20)]);
  });

  it('starts the baseline at the first day with positive value', () => {
    const out = timeWeightedReturnSeries([
      { date: 'd1', value: 0, flow: 0 },     // no activity yet -> omitted
      { date: 'd2', value: 0, flow: 0 },     // omitted
      { date: 'd3', value: 200, flow: 200 }, // baseline 0%
      { date: 'd4', value: 220, flow: 0 },   // +10%
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ date: 'd3', growthPct: 0 });
    expect(out[1].date).toBe('d4');
    expect(out[1].growthPct).toBeCloseTo(10);
  });

  it('reports a negative return for a market loss', () => {
    const out = timeWeightedReturnSeries([
      { date: 'd1', value: 100, flow: 100 },
      { date: 'd2', value: 80, flow: 0 }, // market drops 20%
    ]);
    expect(out[1].growthPct).toBeCloseTo(-20);
  });

  it('returns an empty series for empty input', () => {
    expect(timeWeightedReturnSeries([])).toEqual([]);
  });

  it('returns a single 0% point for a one-day funded series', () => {
    expect(timeWeightedReturnSeries([{ date: 'd1', value: 100, flow: 100 }])).toEqual([
      { date: 'd1', growthPct: 0 },
    ]);
  });
});

describe('stock splits', () => {
  const buy = tx({ type: 'buy', ticker: 'SNDK', shares: 10, price: 400, date: '2024-01-02' });
  const split = tx({ type: 'split', ticker: 'SNDK', split_to: 8, split_from: 1, date: '2024-03-01' });

  it('computes the ratio, and 1 for non-splits or malformed ratios', () => {
    expect(splitRatio(split)).toBe(8);
    expect(splitRatio(tx({ type: 'split', split_to: 1, split_from: 10 }))).toBeCloseTo(0.1);
    expect(splitRatio(tx({ type: 'split', split_to: 0, split_from: 1 }))).toBe(1);
    expect(splitRatio(buy)).toBe(1);
  });

  it('multiplies shares and keeps cost basis in holdings', () => {
    const [h] = computeHoldings([buy, split]);
    expect(h.shares).toBe(80);
    expect(h.totalCost).toBe(4000);
    expect(h.avgCost).toBe(50);
  });

  it('applies a split before same-day trades regardless of input order', () => {
    const sameDaySell = tx({ type: 'sell', ticker: 'SNDK', shares: 40, price: 55, date: '2024-03-01' });
    const [h] = computeHoldings([sameDaySell, buy, split]);
    expect(h.shares).toBe(40);
    expect(h.totalCost).toBe(2000);
    expect(negativeShareViolation([sameDaySell, buy, split])).toBeNull();
  });

  it('ignores a split for a ticker with no position', () => {
    expect(computeHoldings([split])).toEqual([]);
  });

  it('allows selling post-split shares and flags overselling after a reverse split', () => {
    const postSplitSell = tx({ type: 'sell', ticker: 'SNDK', shares: 80, price: 50, date: '2024-04-01' });
    expect(negativeShareViolation([buy, split, postSplitSell])).toBeNull();
    // Without the split, selling 80 of 10 shares is a violation.
    expect(negativeShareViolation([buy, postSplitSell])).not.toBeNull();

    const reverse = tx({ type: 'split', ticker: 'SNDK', split_to: 1, split_from: 10, date: '2024-03-01' });
    const sell5 = tx({ type: 'sell', ticker: 'SNDK', shares: 5, price: 4000, date: '2024-04-01' });
    expect(negativeShareViolation([buy, reverse, sell5])).toMatchObject({ ticker: 'SNDK', date: '2024-04-01' });
  });

  it('values pre-split shares against split-adjusted historical prices', () => {
    const acc = new PortfolioAccumulator([buy, split]);
    // Yahoo history is split-adjusted: the pre-split $400 close shows as $50.
    const before = acc.advanceTo('2024-02-01', new Map([['SNDK', 50]]));
    expect(before.value).toBeCloseTo(-4000 + 80 * 50);
    const after = acc.advanceTo('2024-03-01', new Map([['SNDK', 55]]));
    expect(after.value).toBeCloseTo(-4000 + 80 * 55);
    expect(after.flow).toBe(0);
  });
});
