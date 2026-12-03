import db from '../db.js';
import { AppError } from '../middleware/errorHandler.js';
import type { Transaction, Holding, TransactionType } from '../../../shared/types.js';
import { computeHoldings, computeCashBalance, negativeShareViolation } from './portfolioMath.js';

export function getTransactionsByPortfolio(portfolioId: number): Transaction[] {
  return db
    .prepare('SELECT * FROM transactions WHERE portfolio_id = ? ORDER BY date ASC, type ASC')
    .all(portfolioId) as Transaction[];
}

export interface NewTransactionInput {
  type: TransactionType;
  ticker?: string | null;
  shares?: number | null;
  price?: number | null;
  amount?: number | null;
  split_to?: number | null;
  split_from?: number | null;
  date: string;
}

/** Canonical ticker form. Holdings, share-balance checks and price lookups all
 *  key on the exact string, so every stored ticker must pass through this. */
export function normalizeTicker(ticker: string): string {
  return ticker.trim().toUpperCase();
}

export function addTransaction(portfolioId: number, input: NewTransactionInput): Transaction {
  const ticker = input.ticker ? normalizeTicker(input.ticker) : null;
  const isSplit = input.type === 'split';
  const affectsShares = input.type === 'buy' || input.type === 'sell' || isSplit;

  if (affectsShares) {
    // A reverse split shrinks the balance, which can strand later sells.
    const existing = getTransactionsByPortfolio(portfolioId);
    const proposed = [
      ...existing,
      {
        type: input.type,
        ticker,
        shares: input.shares ?? null,
        split_to: input.split_to ?? null,
        split_from: input.split_from ?? null,
        date: input.date,
      },
    ];
    const violation = negativeShareViolation(proposed);
    if (violation) {
      throw new AppError(
        400,
        `Cannot complete: would result in negative shares for ${violation.ticker} on ${violation.date} (balance would be ${violation.balance.toFixed(4)})`,
      );
    }
  }

  const insert = db.transaction(() => {
    const result = db
      .prepare(
        'INSERT INTO transactions (portfolio_id, type, ticker, shares, price, amount, split_to, split_from, date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        portfolioId,
        input.type,
        ticker,
        input.shares ?? null,
        input.price ?? null,
        input.amount ?? null,
        input.split_to ?? null,
        input.split_from ?? null,
        input.date,
      );

    // Yahoo's historical closes are split-adjusted, but rows cached before the
    // split are not. Drop them so the next performance query refetches the
    // whole series on one consistent share basis.
    if (isSplit && ticker) {
      db.prepare('DELETE FROM price_cache WHERE ticker = ?').run(ticker);
    }
    return result.lastInsertRowid;
  });

  const id = insert();
  return db.prepare('SELECT * FROM transactions WHERE id = ?').get(id) as Transaction;
}

export function deleteTransaction(transactionId: number): boolean {
  const tx = db.prepare('SELECT * FROM transactions WHERE id = ?').get(transactionId) as
    | Transaction
    | undefined;
  if (!tx) return false;

  const remaining = getTransactionsByPortfolio(tx.portfolio_id).filter((t) => t.id !== transactionId);
  const violation = negativeShareViolation(remaining);
  if (violation) {
    throw new AppError(
      400,
      `Cannot delete: would result in negative shares for ${violation.ticker} on ${violation.date} (balance would be ${violation.balance.toFixed(4)})`,
    );
  }

  const result = db.prepare('DELETE FROM transactions WHERE id = ?').run(transactionId);
  return result.changes > 0;
}

export function getHoldings(portfolioId: number): Holding[] {
  return computeHoldings(getTransactionsByPortfolio(portfolioId));
}

export function getCashBalance(portfolioId: number): number {
  return computeCashBalance(getTransactionsByPortfolio(portfolioId));
}
