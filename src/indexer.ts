export type Mode = 'single' | 'tree' | 'smart';
export type Status = 'todo' | 'review' | 'done' | 'skip' | 'missing';
export interface Scope {
  root: string;
  mode: Mode;
  capacity: number;
  name: string;
  pins: string[];
  lang: 'en' | 'zh';
  wiki: boolean;
  layout: string[];
  headings: Record<string, string>;
  star: string;
  auto: boolean;
  restructure: boolean;
}
export interface Entry {
  path: string;
  title: string;
  summary: string;
  status: Status;
  owner: string;
  hash: string;
  autoTitle?: string;
  mtime?: number;
  size?: number;
  star?: boolean;
  was?: Status;
}
export interface Source {
  path: string;
  title: string;
  hash: string;
  mtime: number;
  size: number;
  star: boolean;
}
export interface Write {
  path: string;
  before: string | null;
  after: string;
}
export interface State {
  scopes: Scope[];
  excluded: string[];
  entries: Entry[];
  managed: string[];
  retired: string[];
  legacy: Record<string, { hash: string; header: string; footer: string }>;
  reminders: 'off' | 'daily' | 'weekly';
  lastReminder: number;
  ignore: string[];
}
export const initial = (): State => ({
  scopes: [],
  excluded: [],
  entries: [],
  managed: [],
  retired: [],
  legacy: {},
  reminders: 'off',
  lastReminder: 0,
  ignore: [],
});
export const inside = (p: string, d: string) => d === '/' || p === d || p.startsWith(d + '/');
export const join = (d: string, n: string) => (d === '/' ? n : d + '/' + n);
const parent = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '/');
const tail = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const starter = (root: string, zh: boolean): Scope => ({
  root,
  mode: 'single',
  capacity: 30,
  name: zh ? '内容索引.md' : 'Index.md',
  pins: [],
  lang: zh ? 'zh' : 'en',
  wiki: false,
  layout: ['children', 'recent', 'notes'],
  headings: {},
  star: '',
  auto: true,
  restructure: true,
});
export async function digest(s: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('');
}
export function body(s: string, ignore: string[]) {
  let value = s.replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '');
  for (const name of ignore) {
    const begin = '<!-- ' + name + ':BEGIN daily -->',
      end = '<!-- ' + name + ':END daily -->';
    const i = value.indexOf(begin),
      j = value.indexOf(end, i);
    if (i >= 0 && j > i) value = value.slice(0, i) + value.slice(j + end.length);
  }
  return value
    .split('\n')
    .map((x) => x.trimEnd())
    .join('\n')
    .trim();
}
export function topology(scope: Scope, paths: string[]) {
  const dirs = new Set([scope.root]);
  const children = new Map<string, Set<string>>();
  const totals = new Map<string, number>();
  const local = new Map<string, number>();
  for (const path of paths) {
    if (!inside(path, scope.root)) throw Error('Out of scope ' + path);
    let dir = parent(path);
    local.set(dir, (local.get(dir) || 0) + 1);
    while (true) {
      totals.set(dir, (totals.get(dir) || 0) + 1);
      if (dir === scope.root) break;
      if (dir === '/') throw Error('Invalid root');
      const p = parent(dir);
      if (!children.has(p)) children.set(p, new Set());
      children.get(p)!.add(dir);
      if (scope.mode === 'tree') dirs.add(dir);
      dir = p;
    }
  }
  for (const pin of scope.pins) {
    if (!inside(pin, scope.root) || !totals.has(pin)) throw Error('Invalid pinned folder ' + pin);
    dirs.add(pin);
  }
  function split(dir: string): number {
    const branches = [...(children.get(dir) || [])].sort().map((d) => ({ d, n: split(d) }));
    let n = (local.get(dir) || 0) + branches.reduce((a, x) => a + x.n, 0);
    if (scope.mode === 'smart' && (dirs.has(dir) || n > scope.capacity)) {
      for (const b of branches.sort((a, b) => b.n - a.n)) {
        if (n <= scope.capacity || !b.n) break;
        dirs.add(b.d);
        n -= b.n;
      }
    }
    return dirs.has(dir) ? 0 : n;
  }
  split(scope.root);
  function owner(p: string) {
    let dir = parent(p);
    while (!dirs.has(dir)) {
      if (dir === '/') throw Error('No owner ' + p);
      dir = parent(dir);
    }
    return dir;
  }
  return { dirs, owner };
}
const start = '<!-- folder-index:begin -->',
  end = '<!-- folder-index:end -->';
const id = (p: string) => encodeURIComponent(p).replace(/-/g, '%2D');
const row =
  /^\d+\. (\[\[[^\n]*?\|([^\n]*?)\]\]|\[((?:\\.|[^\]])*)\]\(<[^>]*>\))(?: — (.*?))?\s*<!-- fi:([^ ]+) -->$/;
export function parse(text: string, path: string) {
  const i = text.indexOf(start),
    j = text.indexOf(end);
  if (i < 0 || j < i || i !== text.lastIndexOf(start) || j !== text.lastIndexOf(end))
    throw Error('Unmanaged or damaged index · ' + path);
  const data = new Map<string, { title: string; summary: string }>();
  const managed = text.slice(i + start.length, j).replace(/\r/g, '');
  for (const line of managed.split('\n')) {
    if (!line.trim() || /^## [^\n]+$/.test(line) || /^[-] .*<!-- fi-auto -->$/.test(line)) continue;
    const m = line.match(row);
    if (!m) throw Error('Unrecognized line · ' + path + ' · ' + line.slice(0, 60));
    const key = decodeURIComponent(m[5]);
    if (data.has(key)) throw Error('Duplicate · ' + key);
    data.set(key, { title: (m[2] ?? m[3]).replace(/\\([\\[\]])/g, '$1'), summary: (m[4] || '').trim() });
  }
  return { header: text.slice(0, i), footer: text.slice(j + end.length), data };
}
function anchor(s: Scope, dir: string, path: string, title: string) {
  const label = title.replace(/[\\\[\]]/g, '\\$&').replace(/[\r\n]/g, ' ');
  if (s.wiki && !/[\[\]#|^]/.test(path + title)) return '[[' + path.slice(0, -3) + '|' + label + ']]';
  const relative = dir === '/' ? path : path.slice(dir.length + 1);
  return '[' + label + '](<' + relative.split('/').map(encodeURIComponent).join('/') + '>)';
}
export const labels: Record<string, [string, string]> = {
  overview: ['目录概览', 'Overview'],
  children: ['子目录', 'Folders'],
  recent: ['最近更新', 'Recent'],
  important: ['重要笔记', 'Highlights'],
  notes: ['全部笔记', 'Notes'],
};
function render(
  s: Scope,
  dir: string,
  owned: Entry[],
  children: string[],
  count: number,
  header: string,
  footer: string,
) {
  const zh = s.lang === 'zh';
  const out = [start];
  const auto = (x: string) => '- ' + x + ' <!-- fi-auto -->';
  const link = (e: Entry) => anchor(s, dir, e.path, e.title);
  const sections: Record<string, string[]> = {
    overview: [auto(count + (zh ? ' 篇笔记' : ' notes'))],
    children: children
      .sort()
      .map((c) => auto(anchor(s, dir, join(c, s.name), c.slice(dir === '/' ? 0 : dir.length + 1)))),
    recent: [...owned]
      .sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
      .slice(0, 3)
      .map((e) => auto(link(e))),
    important: owned.filter((e) => e.star).map((e) => auto(link(e))),
    notes: owned.map(
      (e, i) =>
        i + 1 + '. ' + link(e) + (e.summary ? ' — ' + e.summary : '') + ' <!-- fi:' + id(e.path) + ' -->',
    ),
  };
  for (const k of s.layout) {
    const rows = sections[k];
    if (!rows.length && k !== 'notes') continue;
    out.push('', '## ' + (s.headings[k] || labels[k][zh ? 0 : 1]), '', ...rows);
  }
  return header + out.join('\n') + '\n\n' + end + footer;
}
export interface Snapshot {
  sources: Source[];
  indexes: Map<string, string>;
  renames: Map<string, string>;
}
export interface Plan {
  state: State;
  writes: Write[];
  retired: string[];
}
export async function plan(
  previous: State,
  scope: Scope,
  snap: Snapshot,
  edit?: { path: string; status: Status; summary: string },
): Promise<Plan> {
  const state = structuredClone(previous);
  const active = (p: string) => inside(p, scope.root) && !state.excluded.some((d) => inside(p, d));
  if (
    !scope.name.endsWith('.md') ||
    /[\\/:*?"<>|]/.test(scope.name) ||
    scope.name.startsWith('.') ||
    !scope.layout.includes('notes') ||
    scope.layout.some((k) => !Object.hasOwn(labels, k)) ||
    new Set(scope.layout).size !== scope.layout.length ||
    !Number.isSafeInteger(scope.capacity) ||
    scope.capacity < 1
  )
    throw Error('Invalid index settings');
  if (
    state.scopes.some(
      (x) => x.root !== scope.root && (inside(x.root, scope.root) || inside(scope.root, x.root)),
    )
  )
    throw Error('Overlapping folders · ' + scope.root);
  const topo = topology(
    scope,
    snap.sources.map((x) => x.path),
  );
  const pages = new Map<string, ReturnType<typeof parse>>();
  const manual = new Map<string, { title: string; summary: string }>();
  const targets = new Set([...topo.dirs].map((d) => join(d, scope.name)));
  const retired: string[] = [];
  for (const [p, text] of snap.indexes) {
    if (!active(p)) throw Error('Outside selection ' + p);
    if (!targets.has(p) && !state.managed.includes(p) && !state.legacy[p] && state.retired.includes(p))
      continue;
    const old = state.legacy[p];
    if (!targets.has(p) && !state.managed.includes(p) && !old && !text.includes(start))
      throw Error('Unmanaged filename collision · ' + p);
    if (old) {
      if ((await digest(text)) !== old.hash) throw Error('Legacy index changed · ' + p);
      pages.set(p, { ...old, data: new Map() });
    } else {
      const page = parse(text, p);
      pages.set(p, page);
      for (const [key, value] of page.data) {
        if (manual.has(key)) throw Error('Duplicate entry · ' + key);
        manual.set(key, value);
      }
    }
    if (!targets.has(p)) retired.push(p);
  }
  for (const p of [...state.managed, ...Object.keys(state.legacy)])
    if (active(p) && !snap.indexes.has(p)) throw Error('Missing index · ' + p);
  const sourceNames = new Set(snap.sources.map((x) => x.path));
  const prior = new Map(state.entries.filter((x) => active(x.path)).map((e) => [e.path, e]));
  for (const [path, value] of manual) {
    if (!active(path)) {
      if (state.excluded.some((d) => inside(path, d))) continue;
      throw Error('Out-of-scope entry · ' + path);
    }
    if (!prior.has(path) && !sourceNames.has(path)) {
      prior.set(path, {
        path,
        title: value.title,
        summary: value.summary,
        status: 'missing',
        owner: join(scope.root, scope.name),
        hash: '',
      });
    }
  }
  for (const [p, r] of prior) {
    if (state.managed.includes(r.owner) && r.status !== 'missing' && !manual.has(p))
      throw Error('Missing row · ' + p);
  }
  for (const [p, v] of manual) {
    const r = prior.get(p);
    if (!r) continue;
    if (v.summary !== r.summary) {
      r.summary = v.summary;
      r.status = v.summary ? 'done' : 'todo';
    }
    r.title = v.title;
  }
  const paths = sourceNames;
  const moved = new Map<string, string>();
  const candidates = new Map<string, string[]>(),
    fresh = new Map<string, number>();
  for (const x of prior.values())
    if (!paths.has(x.path) && x.hash) candidates.set(x.hash, [...(candidates.get(x.hash) || []), x.path]);
  for (const f of snap.sources) if (!prior.has(f.path)) fresh.set(f.hash, (fresh.get(f.hash) || 0) + 1);
  for (const f of snap.sources) {
    const from = candidates.get(f.hash);
    if (from?.length === 1 && fresh.get(f.hash) === 1 && !prior.has(f.path)) moved.set(f.path, from[0]);
  }
  for (const [old, next] of snap.renames)
    if (prior.has(old) && !paths.has(old) && paths.has(next) && !prior.has(next)) moved.set(next, old);
  const newRows: Entry[] = [];
  const groups = new Map<string, Entry[]>();
  const nav = new Map<string, string[]>();
  const totals = new Map<string, number>();
  for (const dir of topo.dirs) {
    groups.set(dir, []);
    nav.set(dir, []);
  }
  for (const dir of topo.dirs) if (dir !== scope.root) nav.get(topo.owner(dir))!.push(dir);
  for (const f of snap.sources) {
    if (!active(f.path) || targets.has(f.path)) throw Error('Invalid source ' + f.path);
    const k = moved.get(f.path) || f.path;
    const old = prior.get(k),
      direct = manual.get(k);
    prior.delete(k);
    const dir = topo.owner(f.path);
    const summary = old?.summary ?? direct?.summary ?? '';
    const title = old?.title && old.title !== old.autoTitle ? old.title : (!old && direct?.title) || f.title;
    let status: Status = old?.status ?? (summary ? 'done' : 'todo');
    if (status === 'missing') status = old?.was ?? (summary ? 'review' : 'todo');
    if (status === 'done' && old?.hash && old.hash !== f.hash) status = 'review';
    const entry: Entry = { ...f, title, autoTitle: f.title, owner: join(dir, scope.name), summary, status };
    if (edit?.path === f.path) {
      if (
        old?.hash !== f.hash ||
        (direct && direct.summary !== previous.entries.find((x) => x.path === k)?.summary)
      )
        throw Error('Note changed · ' + f.path);
      entry.summary = edit.summary.trim();
      entry.status = edit.status;
    }
    if (/[\n\r]|<!-- fi:|<!-- folder-index:/.test(entry.summary)) throw Error('Invalid summary · ' + f.path);
    groups.get(dir)!.push(entry);
    newRows.push(entry);
    for (let d = dir; ; d = topo.owner(d)) {
      totals.set(d, (totals.get(d) || 0) + 1);
      if (d === scope.root) break;
    }
  }
  if (edit && !newRows.some((e) => e.path === edit.path))
    throw Error('Source no longer present · ' + edit.path);
  for (const r of prior.values()) {
    if (r.status !== 'missing') r.was = r.status;
    r.status = 'missing';
    newRows.push(r);
  }
  state.entries = state.entries
    .filter((x) => !active(x.path))
    .concat(newRows)
    .sort((a, b) => (a.path < b.path ? -1 : a.path === b.path ? 0 : 1));
  state.scopes = state.scopes
    .filter((x) => x.root !== scope.root)
    .concat(scope)
    .sort((a, b) => a.root.localeCompare(b.root));
  state.managed = state.managed
    .filter((p) => !active(p))
    .concat([...targets])
    .sort();
  const writes: Write[] = [];
  for (const [dir, entries] of groups) {
    const path = join(dir, scope.name);
    const before = snap.indexes.get(path) ?? null;
    const page = pages.get(path);
    if (before !== null && !page) throw Error('Index conflict · ' + path);
    const header = page?.header ?? '# ' + (dir === '/' ? scope.name.slice(0, -3) : tail(dir)) + '\n\n';
    const after = render(
      scope,
      dir,
      entries,
      nav.get(dir)!,
      totals.get(dir) || 0,
      header,
      page?.footer ?? '\n',
    );
    const result = parse(after, path);
    if (
      result.data.size !== entries.length ||
      entries.some((e) => result.data.get(e.path)?.summary !== e.summary)
    )
      throw Error('Validation failed · ' + path);
    if (before !== after) writes.push({ path, before, after });
    delete state.legacy[path];
  }
  for (const path of retired) {
    const page = pages.get(path)!;
    const before = snap.indexes.get(path)!;
    const after = page.header + start + '\n' + end + page.footer;
    writes.push({ path, before, after });
    delete state.legacy[path];
  }
  state.retired = [...new Set([...state.retired, ...retired])].filter((p) => !targets.has(p));
  if (new Set(newRows.map((e) => e.path)).size !== newRows.length) throw Error('Duplicate source');
  return { state, writes, retired };
}
