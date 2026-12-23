import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, starter, plan, body, topology, parse, Source, Snapshot, Scope } from '../src/indexer';
import { commit, recover, IO, Saved } from '../src/journal';
const file = (path: string): Source => ({
  path,
  title: path.split('/').pop()!.slice(0, -3),
  hash: path,
  mtime: 1,
  size: 2,
  star: false,
});
const snap = (...paths: string[]): Snapshot => ({
  sources: paths.map(file),
  indexes: new Map(),
  renames: new Map(),
});
const root = starter('A', true);
test('empty setup, independent folders and overlap', async () => {
  assert.equal(initial().scopes.length, 0);
  const a = await plan(initial(), root, snap('A/B/C.md'));
  assert.deepEqual(
    a.writes.map((x) => x.path),
    ['A/内容索引.md'],
  );
  const b = await plan(a.state, starter('B', false), snap('B/X.md'));
  assert.equal(b.state.entries.length, 2);
  await assert.rejects(plan(b.state, starter('A/B', true), snap()), /Overlapping/);
});
test('manual summary, external text, reload, review, move and missing', async () => {
  const a = snap('A/X [1].md');
  const p = await plan(initial(), root, a);
  const w = p.writes[0];
  a.indexes.set(w.path, 'Intro\n' + w.after.replace(' <!-- fi:', ' — handwritten <!-- fi:') + '\nFooter');
  const q = await plan(p.state, root, a);
  assert.equal(q.writes.length, 0);
  assert.equal(q.state.entries[0].summary, 'handwritten');
  assert.equal((await plan(initial(), root, a)).state.entries[0].summary, 'handwritten');
  a.sources[0].hash = 'different';
  const changed = await plan(q.state, root, a);
  assert.equal(changed.state.entries[0].status, 'review');
  a.sources[0].path = 'A/Y.md';
  const moved = await plan(changed.state, root, a);
  assert.equal(moved.state.entries[0].summary, 'handwritten');
  assert.match(moved.writes[0].after, /^Intro[\s\S]*Footer$/);
  a.indexes.set(w.path, moved.writes[0].after);
  a.sources = [];
  const gone = await plan(moved.state, root, a);
  assert.equal(gone.state.entries[0].status, 'missing');
  assert.equal(gone.state.entries[0].summary, 'handwritten');
});
test('reject unmanaged targets, malformed and missing rows', async () => {
  const a = snap('A/B.md');
  const p = await plan(initial(), root, a);
  const w = p.writes[0];
  for (const bad of ['Personal note', w.after.replace('1. ', 'x'), w.after.replace(/^1\..*$/m, '')]) {
    a.indexes.set(w.path, bad);
    await assert.rejects(plan(p.state, root, a));
  }
});
test('nested modes, special links and stable rendering', async () => {
  const a = snap('A/B/C/d.md', 'A/B/e # 混合.md', 'A/q.md');
  for (const mode of ['tree', 'single', 'smart'] as const) {
    const s = { ...root, mode, capacity: 1, wiki: true };
    a.indexes.clear();
    const p = await plan(initial(), s, a);
    assert.equal(p.writes.length, mode === 'single' ? 1 : 3);
    for (const w of p.writes) a.indexes.set(w.path, w.after);
    assert.equal((await plan(p.state, s, a)).writes.length, 0);
    assert.equal(p.writes.flatMap((w) => [...parse(w.after, w.path).data.keys()]).length, 3);
  }
});
test('hash excludes configured daily output and metadata', () => {
  assert.equal(
    body('---\nx: a\n---\nhello\n<!-- Z:BEGIN daily -->\nnotes\n<!-- Z:END daily -->', ['Z']),
    'hello',
  );
});
test('restore on I/O failure, no write on stale preview, preserve conflicts', async () => {
  const store = new Map([
      ['a', '0'],
      ['b', '0'],
    ]),
    saved: Saved[] = [];
  const io: IO = {
    read: async (p) => store.get(p) ?? null,
    change: async (w) => {
      if (w.path === 'b' && w.after === '1') throw Error('disk');
      store.set(w.path, w.after);
    },
    persist: async (s) => {
      saved.push(s);
    },
  };
  const p = {
    state: initial(),
    retired: [],
    writes: ['a', 'b'].map((path) => ({ path, before: '0', after: '1' })),
  };
  await assert.rejects(commit(io, initial(), p), /disk/);
  assert.deepEqual([...store.values()], ['0', '0']);
  store.set('b', 'manual');
  await assert.rejects(commit(io, initial(), p), /changed/);
  await assert.rejects(recover(io, saved[0]), /review/);
  assert.equal(store.get('b'), 'manual');
});
test('ten thousand notes preserve unique ownership', () => {
  const paths = Array.from(
    { length: 10000 },
    (_, i) => 'A/' + Math.floor(i / 100) + '/part' + (i % 6) + '/' + i + '.md',
  );
  const tree = topology({ ...root, mode: 'smart' }, paths);
  assert(paths.every((x) => tree.dirs.has(tree.owner(x))));
});
test('add, split, merge, split again and recover summary in a nested folder', async () => {
  const scope: Scope = { ...root, mode: 'smart', capacity: 1 };
  const a = snap('A/B/x.md');
  let state = initial();
  const update = async () => {
    const p = await plan(state, scope, a);
    state = p.state;
    for (const op of p.writes) a.indexes.set(op.path, op.after);
    return p;
  };
  await update();
  a.indexes.set('A/内容索引.md', a.indexes.get('A/内容索引.md')!.replace(' <!-- fi:', ' — Keep me <!-- fi:'));
  a.sources.push(file('A/z.md'));
  await update();
  const nested = 'A/B/内容索引.md';
  assert.equal(state.entries.find((e) => e.path === 'A/B/x.md')!.owner, nested);
  assert.match(a.indexes.get(nested)!, /Keep me/);
  a.indexes.set(nested, 'Personal\n' + a.indexes.get(nested));
  a.sources.pop();
  assert.deepEqual((await update()).retired, [nested]);
  assert.match(a.indexes.get(nested)!, /^Personal/);
  assert.match(a.indexes.get('A/内容索引.md')!, /Keep me/);
  a.sources.push(file('A/j.md'));
  await update();
  assert.match(a.indexes.get(nested)!, /Keep me/);
  assert.equal((await update()).writes.length, 0);
});
test('recover marked transaction after final write before state commit', async () => {
  const target = { ...initial(), scopes: [root] };
  const saved: Saved[] = [];
  const io: IO = {
    read: async () => 'new',
    change: async () => {
      throw Error('unexpected write');
    },
    persist: async (s) => {
      saved.push(s);
    },
  };
  await recover(io, {
    state: initial(),
    pending: [{ path: 'A/index.md', before: null, after: 'new' }],
    target,
  });
  assert.deepEqual(saved, [{ state: target }]);
});
