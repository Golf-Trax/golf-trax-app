/**
 * Tells the native glue about every committed change to a stored round, whoever
 * made it: a tap, a notes edit, a cloud pull, an import, a delete, sign-out.
 * Hooking the tables rather than the callers means no future writer can forget.
 * Only the store apps install these hooks; the browser build never loads this.
 */
import type { Transaction } from 'dexie'
import { db } from '@/db/db'

/** `table` says whether the card itself or only its op log changed. */
type Listener = (roundId: string, table: 'rounds' | 'scoreOps') => void

function afterCommit(tx: Transaction, fn: () => void): void {
  // Only the outermost transaction reports completion.
  let root = tx as Transaction & { parent?: Transaction }
  while (root.parent) root = root.parent as typeof root
  root.on('complete', fn)
}

/** Call `fn` after each commit that touched a round or its ops. */
export function onRoundStored(fn: Listener): () => void {
  const roundWritten = (id: string, tx: Transaction) => afterCommit(tx, () => fn(id, 'rounds'))
  const created = (id: string, _obj: unknown, tx: Transaction) => roundWritten(id, tx)
  const updated = (_mods: unknown, id: string, _obj: unknown, tx: Transaction) => roundWritten(id, tx)
  const opCreated = (_key: unknown, op: { round: string }, tx: Transaction) =>
    afterCommit(tx, () => fn(op.round, 'scoreOps'))

  db.rounds.hook('creating', created)
  db.rounds.hook('updating', updated)
  db.rounds.hook('deleting', created)
  db.scoreOps.hook('creating', opCreated)
  return () => {
    db.rounds.hook('creating').unsubscribe(created)
    db.rounds.hook('updating').unsubscribe(updated)
    db.rounds.hook('deleting').unsubscribe(created)
    db.scoreOps.hook('creating').unsubscribe(opCreated)
  }
}
