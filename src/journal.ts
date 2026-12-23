import type { Plan, State, Write } from './indexer';
export interface IO {
  read(path: string): Promise<string | null>;
  change(op: Write): Promise<void>;
  persist(value: Saved): Promise<void>;
}
export interface Saved {
  state: State;
  pending?: Write[];
  target?: State;
}
export async function recover(io: IO, saved: Saved) {
  const writes = saved.pending || [];
  if (saved.target) {
    const versions = await Promise.all(writes.map((w) => io.read(w.path)));
    if (versions.every((current, i) => current === writes[i].after)) {
      await io.persist({ state: saved.target });
      return saved.target;
    }
  }
  const conflicts: string[] = [];
  for (const w of [...writes].reverse()) {
    const current = await io.read(w.path);
    if (current === w.before) continue;
    if (current !== w.after) {
      conflicts.push(w.path);
      continue;
    }
    // Never delete a newly created page. It can be re-adopted on preview.
    if (w.before === null) continue;
    await io.change({ path: w.path, before: w.after, after: w.before });
  }
  if (conflicts.length) throw Error('Recovery needs review · ' + conflicts.join(', '));
  await io.persist({ state: saved.state });
  return saved.state;
}
export async function commit(io: IO, before: State, plan: Plan) {
  if (!plan.writes.length) {
    if (JSON.stringify(plan.state) !== JSON.stringify(before)) await io.persist({ state: plan.state });
    return;
  }
  const saved = { state: before, pending: plan.writes, target: plan.state };
  for (const op of plan.writes)
    if ((await io.read(op.path)) !== op.before) throw Error('File changed · ' + op.path);
  await io.persist(saved);
  try {
    for (const op of plan.writes) await io.change(op);
    for (const op of plan.writes)
      if ((await io.read(op.path)) !== op.after) throw Error('Verification failed · ' + op.path);
    await io.persist({ state: plan.state });
  } catch (error) {
    try {
      await recover(io, { state: before, pending: plan.writes });
    } catch (recovery) {
      throw new AggregateError([error, recovery], String(error) + ' / ' + String(recovery));
    }
    throw error;
  }
}
