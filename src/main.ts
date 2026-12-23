import { ItemView, Modal, Notice, Plugin, PluginSettingTab, TFile, TFolder, WorkspaceLeaf } from 'obsidian';
import {
  Entry,
  State,
  Scope,
  Plan,
  Snapshot,
  initial,
  plan,
  starter,
  labels,
  body,
  digest,
  Write,
  inside,
  join,
} from './indexer';
import { commit, recover, Saved, IO } from './journal';
import { t, files, Store, report, checkPath, allowed, button, field, toggle, list } from './ui';
const view = 'folder-index-desk';
function names() {
  return {
    todo: t('待填写', 'To write'),
    review: t('待复核', 'Review'),
    missing: t('待确认', 'Missing'),
    done: t('已填写', 'Done'),
    skip: t('无需摘要', 'Skipped'),
  };
}
export default class IndexPlugin extends Plugin {
  state = initial();
  store!: Store<Saved>;
  bar!: HTMLElement;
  busy = false;
  blocked = false;
  alive = true;
  generation = 0;
  changes = new Map<string, string>();
  movedFolders = new Map<string, string>();
  dirty = new Set<string>();
  timers = new Map<string, number>();
  pending = new Set<string>();
  ready = false;
  previewRoot = '';
  io: IO = {
    read: async (p) => {
      checkPath(p);
      const file = this.app.vault.getFileByPath(p);
      return file ? await this.app.vault.read(file) : null;
    },
    change: async (w) => {
      checkPath(w.path);
      const v = this.app.vault;
      if (w.before === null) {
        await v.create(w.path, w.after);
        return;
      }
      const f = v.getFileByPath(w.path);
      if (!f) throw Error('Missing ' + w.path);
      await v.process(f, (current) => {
        if (current !== w.before) throw Error(t('内容已变化 ', 'File changed ') + w.path);
        return w.after;
      });
    },
    persist: (s) => this.store.save(s),
  };
  async onload() {
    this.store = new Store(this);
    const saved = await this.store.load();
    if (saved) this.state = saved.state;
    this.bar = this.addStatusBarItem();
    this.bar.onclick = () => void this.open();
    this.registerView(view, (leaf) => new Desk(leaf, this));
    this.addRibbonIcon('list-checks', t('内容索引', 'Folder indexes'), () => void this.open());
    this.addSettingTab(new Settings(this));
    this.addCommand({
      id: 'desk',
      name: t('整理摘要', 'Review summaries'),
      callback: () => void this.open(),
    });
    this.addCommand({
      id: 'scope',
      name: t('选择文件夹并预览', 'Choose folder and preview'),
      callback: () => this.setup(),
    });
    this.addCommand({
      id: 'locate',
      name: t('定位当前笔记', 'Locate current note'),
      callback: () => void this.open(this.app.workspace.getActiveFile()?.path),
    });
    this.registerEvent(
      this.app.workspace.on('file-menu', (m, f) => {
        if (f instanceof TFolder)
          m.addItem((item) =>
            item
              .setTitle(t('预览内容索引', 'Preview folder index'))
              .setIcon('list-tree')
              .onClick(() => this.setup(f.path)),
          );
      }),
    );
    this.refresh();
    this.app.workspace.onLayoutReady(() => void this.start(saved).catch(report));
  }
  async start(saved?: Saved) {
    if (!this.alive) return;
    if (saved?.pending) this.state = await recover(this.io, saved);
    this.ready = true;
    const v = this.app.vault;
    this.registerEvent(v.on('modify', (f) => this.queue(f.path)));
    this.registerEvent(v.on('create', (f) => this.queue(f.path)));
    this.registerEvent(v.on('delete', (f) => this.queue(f.path)));
    this.registerEvent(
      v.on('rename', (f, old) => {
        if (f instanceof TFolder) {
          for (const [from, to] of this.movedFolders)
            if (inside(to, old)) this.movedFolders.set(from, f.path + to.slice(old.length));
          this.movedFolders.set(old, f.path);
        }
        for (const e of this.state.entries) {
          const last = this.changes.get(e.path) || e.path;
          if (inside(last, old)) this.changes.set(e.path, f.path + last.slice(old.length));
        }
        this.queue(old);
        this.queue(f.path);
      }),
    );
    for (const s of this.state.scopes) if (s.auto) this.schedule(s.root);
    this.registerInterval(window.setInterval(() => void this.remind().catch(report), 3600000));
    await this.remind();
  }
  async remind() {
    const r = this.state.reminders;
    if (
      this.busy ||
      r === 'off' ||
      !this.state.scopes.length ||
      !this.count() ||
      Date.now() - this.state.lastReminder < (r === 'daily' ? 1 : 7) * 86400000
    )
      return;
    new Notice(t('待整理摘要 ', 'Summaries to review ') + this.count());
    await this.persist({ ...this.state, lastReminder: Date.now() });
  }
  onunload() {
    this.alive = false;
    for (const id of this.timers.values()) window.clearTimeout(id);
  }
  queue(p: string) {
    if (this.previewRoot && inside(p, this.previewRoot) && !this.state.excluded.some((x) => inside(p, x)))
      this.generation++;
    for (const s of this.state.scopes)
      if (allowed(p, [s.root], this.state.excluded)) {
        this.generation++;
        this.dirty.add(p);
        if (s.auto) this.schedule(s.root);
      }
  }
  schedule(root: string) {
    window.clearTimeout(this.timers.get(root));
    this.timers.set(
      root,
      window.setTimeout(() => {
        if (!this.alive || this.blocked) return;
        if (this.busy) {
          this.schedule(root);
          return;
        }
        const s = this.state.scopes.find((x) => x.root === root);
        if (s?.auto) void this.run(s, false).catch(report);
      }, 1200),
    );
  }
  count() {
    return this.state.entries.filter(
      (x) =>
        allowed(
          x.path,
          this.state.scopes.map((s) => s.root),
          this.state.excluded,
        ) &&
        (x.status === 'todo' || x.status === 'review'),
    ).length;
  }
  refresh() {
    this.bar.setText(
      t('索引 ', 'Index ') + this.count() + (this.pending.size ? t(' · 待预览', ' · Preview required') : ''),
    );
    for (const l of this.app.workspace.getLeavesOfType(view)) if (l.view instanceof Desk) l.view.render();
  }
  async open(p?: string) {
    const w = this.app.workspace;
    let leaf = w.getLeavesOfType(view)[0] || w.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: view, active: true });
    await w.revealLeaf(leaf);
    if (leaf.view instanceof Desk) {
      leaf.view.selected = p || '';
      leaf.view.render();
    }
  }
  setup(path?: string) {
    const current = this.state.scopes.find((x) => x.root === path);
    const suggestion = starter(path || '', t('中', 'en') === '中');
    if (Object.keys(this.state.legacy).length) {
      suggestion.name = '内容索引.md';
      suggestion.mode = 'smart';
      suggestion.capacity = 15;
    }
    new Setup(this, structuredClone(current ?? suggestion)).open();
  }
  guard() {
    if (!this.ready || this.busy || this.blocked || !this.alive)
      throw Error(t('索引忙或需要恢复，请检查提示', 'Index busy or recovery required'));
  }
  async persist(s: State) {
    this.guard();
    this.busy = true;
    try {
      await this.store.save({ state: s });
      this.state = s;
      this.generation++;
      this.refresh();
    } finally {
      this.busy = false;
    }
  }
  async scan(scope: Scope, state: State): Promise<Snapshot> {
    const { vault, metadataCache } = this.app;
    const snap: Snapshot = { sources: [], indexes: new Map(), renames: new Map(this.changes) };
    const records = new Map(state.entries.map((x) => [x.path, x]));
    const managed = new Set([...state.managed, ...Object.keys(state.legacy)]);
    const old = this.state.scopes.find((s) => s.root === scope.root);
    const dirty = new Set(this.dirty);
    const skip = new Set(state.retired);
    for (const f of files(this.app, [scope.root], state.excluded)) {
      if (skip.has(f.path) && f.name !== scope.name) continue;
      if (f.name === scope.name || managed.has(f.path)) {
        snap.indexes.set(f.path, await vault.read(f));
        continue;
      }
      const prev = records.get(f.path);
      const fm = metadataCache.getFileCache(f)?.frontmatter;
      const title = String(fm?.title || f.basename)
        .replace(/[\r\n]/g, ' ')
        .trim();
      const hash =
        prev?.hash && old && prev.mtime === f.stat.mtime && prev.size === f.stat.size && !dirty.has(f.path)
          ? prev.hash
          : await digest(body(await vault.read(f), state.ignore));
      snap.sources.push({
        path: f.path,
        title,
        mtime: f.stat.mtime,
        size: f.stat.size,
        hash,
        star: Boolean(scope.star && fm?.[scope.star]),
      });
    }
    return snap;
  }
  async run(s: Scope, preview: boolean, proposed = this.state, edit?: Parameters<typeof plan>[3]) {
    this.guard();
    this.busy = true;
    if (preview) this.previewRoot = s.root;
    const revision = this.generation;
    let p: Plan;
    try {
      proposed = structuredClone(proposed);
      for (const [from, to] of this.movedFolders) {
        if (
          from === s.root ||
          !allowed(from, [s.root], proposed.excluded) ||
          !allowed(to, [s.root], proposed.excluded)
        )
          continue;
        const move = (x: string) => (inside(x, from) ? to + x.slice(from.length) : x);
        proposed.managed = proposed.managed.map(move);
        proposed.retired = proposed.retired.map(move);
        s = { ...s, pins: s.pins.map(move) };
        for (const e of proposed.entries) e.owner = move(e.owner);
      }
      const snapshot = await this.scan(s, proposed);
      p = await plan(proposed, s, snapshot, edit);
      if (revision !== this.generation)
        throw Error(t('文件已变动，请重新预览', 'Files changed. Preview again.'));
      if (
        !preview &&
        (p.writes.some((w) => this.state.legacy[w.path]) ||
          (!s.restructure && (p.retired.length || p.writes.some((w) => w.before === null))))
      ) {
        this.pending.add(s.root);
        this.refresh();
        if (edit) throw Error(t('请先预览目录结构变化', 'Preview structural changes first'));
        return;
      }
    } finally {
      this.busy = false;
    }
    if (preview) {
      new Preview(this, p, s, revision).open();
      return;
    }
    await this.apply(p, s, revision);
  }
  async apply(p: Plan, s: Scope, revision: number) {
    this.guard();
    if (this.generation !== revision)
      throw Error(t('预览已过期，请重新预览', 'Stale preview. Preview again.'));
    this.busy = true;
    try {
      const previewStateChanged = JSON.stringify(this.state) !== JSON.stringify(p.state);
      await commit(this.io, this.state, p);
      this.state = p.state;
      this.generation++;
      this.pending.delete(s.root);
      for (const k of this.movedFolders.keys()) if (inside(k, s.root)) this.movedFolders.delete(k);
      for (const k of this.changes.keys()) if (inside(k, s.root)) this.changes.delete(k);
      if (this.generation === revision + 1)
        for (const k of this.dirty) if (inside(k, s.root)) this.dirty.delete(k);
      this.previewRoot = '';
      if (p.writes.length || previewStateChanged) this.refresh();
    } catch (e) {
      if (e instanceof AggregateError) this.blocked = true;
      throw e;
    } finally {
      this.busy = false;
    }
  }
}
class Setup extends Modal {
  constructor(
    public plugin: IndexPlugin,
    public s: Scope,
  ) {
    super(plugin.app);
  }
  onOpen() {
    const el = this.contentEl,
      s = this.s,
      p = this.plugin;
    el.addClass('sp-dialog');
    this.titleEl.setText(t('内容索引范围', 'Index scope'));
    const folders: Record<string, string> = {
      '': t('选择目录', 'Choose folder'),
      '/': t('仓库根目录', 'Vault root'),
    };
    for (const f of this.app.vault.getAllFolders().sort((a, b) => a.path.localeCompare(b.path)))
      if (!p.state.excluded.some((d) => inside(f.path, d))) folders[f.path] = f.path;
    field(el, t('文件夹', 'Folder'), s.root, (v) => (this.s.root = v), folders);
    field(el, t('结构', 'Structure'), s.mode, (v) => (s.mode = v as Scope['mode']), {
      single: t('单页', 'Single page'),
      tree: t('逐级', 'Per folder'),
      smart: t('智能拆分', 'Adaptive'),
    });
    field(el, t('智能拆分容量', 'Adaptive capacity'), String(s.capacity), (v) => (s.capacity = Number(v)));
    field(
      el,
      t('固定子目录（完整路径）', 'Pinned subfolders (full paths)'),
      s.pins.join(', '),
      (v) => (s.pins = list(v)),
    );
    field(el, t('索引文件名', 'Index filename'), s.name, (v) => (s.name = v));
    field(el, t('文档语言', 'Document language'), s.lang, (v) => (s.lang = v as Scope['lang']), {
      zh: '中文',
      en: 'English',
    });
    toggle(el, t('使用双链', 'Wiki links'), s.wiki, (v) => (s.wiki = v));
    field(el, t('重要笔记标志属性', 'Highlight flag property'), s.star, (v) => (s.star = v));
    field(el, t('章节顺序', 'Section order'), s.layout.join(', '), (v) => (s.layout = list(v)));
    const advanced = el.createEl('details');
    advanced.createEl('summary', { text: t('可选章节及标题', 'Sections and custom headings') });
    for (const [key, pair] of Object.entries(labels))
      field(
        advanced,
        key + ' · ' + pair[s.lang === 'zh' ? 0 : 1],
        s.headings[key] || '',
        (v) => (s.headings[key] = v),
      );
    toggle(
      el,
      t('自动生成与合并子索引', 'Automatically create and merge child indexes'),
      s.restructure,
      (v) => (s.restructure = v),
    );
    toggle(el, t('确认后自动维护', 'Maintain after confirmation'), s.auto, (v) => (s.auto = v));
    button(
      el,
      t('预览变更', 'Preview changes'),
      async () => {
        checkPath(s.root);
        s.pins.forEach(checkPath);
        if (p.state.excluded.some((d) => inside(s.root, d))) throw Error(t('目录已排除', 'Folder excluded'));
        await p.run(s, true);
        this.close();
      },
      true,
    );
  }
}
class Preview extends Modal {
  constructor(
    public p: IndexPlugin,
    public plan: Plan,
    public s: Scope,
    public revision: number,
  ) {
    super(p.app);
  }
  onOpen() {
    const el = this.contentEl;
    el.addClass('sp-dialog');
    this.titleEl.setText(t('预览', 'Preview') + ' · ' + this.s.root);
    el.createEl('p', {
      text:
        this.plan.writes.length +
        t(
          ' 个文件变更。旧索引仅移除受管区域，保留文件。',
          ' file changes. Retired pages keep their files and personal text.',
        ),
    });
    for (const w of this.plan.writes) {
      const d = el.createEl('details', { cls: 'sp-card' });
      d.createEl('summary', {
        text: (w.before === null ? '+ ' : this.plan.retired.includes(w.path) ? '− ' : '~ ') + w.path,
      });
      if (w.before !== null) {
        d.createEl('strong', { text: t('原文', 'Before') });
        d.createEl('pre', { text: w.before });
      }
      d.createEl('strong', { text: t('目标', 'After') });
      d.createEl('pre', { text: w.after });
    }
    button(
      el,
      t('确认并应用', 'Confirm and apply'),
      async () => {
        await this.p.apply(this.plan, this.s, this.revision);
        this.close();
        await this.p.open();
      },
      true,
    );
  }
}
class Desk extends ItemView {
  selected = '';
  filter = '';
  search = '';
  skipped = new Set<string>();
  drafts = new Map<string, string>();
  constructor(
    leaf: WorkspaceLeaf,
    public p: IndexPlugin,
  ) {
    super(leaf);
  }
  getViewType() {
    return view;
  }
  getDisplayText() {
    return t('内容索引', 'Folder indexes');
  }
  getIcon() {
    return 'list-checks';
  }
  async onOpen() {
    this.render();
  }
  render() {
    const el = this.contentEl,
      p = this.p;
    if (!p.state) return;
    const active = el.querySelector('textarea:focus');
    if (active) return;
    el.empty();
    el.addClass('standalone-pane');
    el.createEl('h3', { text: this.getDisplayText() });
    const a = el.createDiv({ cls: 'sp-actions' });
    button(a, t('选择文件夹', 'Choose folder'), () => p.setup(), true);
    for (const s of p.state.scopes) {
      const group = el.createDiv({ cls: 'sp-actions' });
      group.createSpan({ text: s.root + (p.pending.has(s.root) ? ' •' : s.auto ? '' : ' ⏸') });
      button(group, t('预览', 'Preview'), () => p.setup(s.root));
      if (s.auto)
        button(group, t('暂停', 'Pause'), () =>
          p.persist({ ...p.state, scopes: p.state.scopes.map((x) => (x === s ? { ...x, auto: false } : x)) }),
        );
      if (!s.auto)
        button(group, t('停止管理', 'Unmanage'), () =>
          p.persist({ ...p.state, scopes: p.state.scopes.filter((x) => x !== s) }),
        );
      button(group, t('打开', 'Open'), () => this.app.workspace.openLinkText(join(s.root, s.name), ''));
    }
    if (!p.state.scopes.length) {
      el.createEl('p', {
        text:
          t(
            '选择一个文件夹，预览后开始维护。已保留的记录 ',
            'Choose a folder and preview to begin. Saved entries ',
          ) + p.state.entries.length,
      });
      return;
    }
    const rows = p.state.entries.filter((x) =>
      allowed(
        x.path,
        p.state.scopes.map((s) => s.root),
        p.state.excluded,
      ),
    );
    const done = rows.filter((x) => x.status === 'done' || x.status === 'skip').length;
    el.createDiv({ text: done + ' / ' + rows.length + ' · ' + t('已整理', 'Reviewed'), cls: 'sp-meta' });
    const bar = el.createEl('progress');
    bar.max = Math.max(1, rows.length);
    bar.value = done;
    field(
      el,
      t('筛选', 'Filter'),
      this.filter,
      (v) => {
        this.filter = v;
        this.selected = '';
        this.skipped.clear();
        this.render();
      },
      { '': t('待处理', 'Pending'), all: t('全部', 'All'), ...names() },
    );
    const input = field(el, t('查找', 'Find'), this.search, () => {});
    input.onchange = () => {
      this.search = input.value;
      this.selected = '';
      this.render();
    };
    const matches = rows.filter(
      (x) =>
        (this.filter === 'all' ||
          (this.filter ? x.status === this.filter : !['done', 'skip'].includes(x.status))) &&
        x.path.toLowerCase().includes(this.search.toLowerCase()),
    );
    const e = rows.find((x) => x.path === this.selected) || matches.find((x) => !this.skipped.has(x.path));
    if (!e) {
      el.createEl('p', { text: t('当前队列已完成', 'Queue complete') });
      if (this.skipped.size)
        button(el, t('查看跳过的笔记', 'Revisit skipped'), () => {
          this.skipped.clear();
          this.render();
        });
      return;
    }
    const card = el.createDiv({ cls: 'sp-card' });
    card.createSpan({ text: names()[e.status], cls: 'sp-tag' });
    card.createEl('h4', { text: e.title });
    card.createDiv({ text: e.path, cls: 'sp-meta' });
    const s = p.state.scopes.find((x) => inside(e.path, x.root))!;
    const f = this.app.vault.getFileByPath(e.path);
    if (f) {
      const pre = card.createEl('pre');
      void this.app.vault
        .cachedRead(f)
        .then((x) => pre.setText(body(x, p.state.ignore).slice(0, 2400)))
        .catch(report);
    }
    const area = card.createEl('textarea', { placeholder: t('一句话摘要', 'One-line summary') });
    area.value = this.drafts.get(e.path) ?? e.summary;
    area.oninput = () => this.drafts.set(e.path, area.value);
    const originalHash = e.hash;
    const originalSummary = e.summary;
    const actions = card.createDiv({ cls: 'sp-actions' });
    const save = async (status: Entry['status']) => {
      if (status === 'done' && !area.value.trim()) throw Error(t('请填写摘要', 'Enter a summary'));
      const current = p.state.entries.find((x) => x.path === e.path);
      if (!current || current.hash !== originalHash || current.summary !== originalSummary)
        throw Error(t('笔记或摘要已变化，请重新打开', 'Note or summary changed. Reopen before editing.'));
      await p.run(s, false, p.state, { path: e.path, status, summary: area.value });
      this.drafts.delete(e.path);
      this.selected = '';
      this.render();
    };
    if (f && e.status !== 'missing') {
      button(actions, t('保存并继续', 'Save & next'), () => save('done'), true);
      if (e.status === 'review') button(actions, t('复核通过', 'Approve'), () => save('done'));
      button(actions, t('无需摘要', 'Skip summary'), () => save('skip'));
      button(actions, t('原文', 'Source'), () => this.app.workspace.getLeaf('tab').openFile(f));
    } else if (!f && e.status === 'missing') {
      button(actions, t('清理缺失记录', 'Remove missing record'), () => {
        const m = new Modal(this.app);
        m.contentEl.createEl('p', { text: e.path });
        button(m.contentEl, t('确认移除该条记录', 'Confirm removal'), async () => {
          if (this.app.vault.getFileByPath(e.path)) throw Error('File exists');
          await p.persist({ ...p.state, entries: p.state.entries.filter((r) => r.path !== e.path) });
          m.close();
        });
        m.open();
      });
    }
    button(actions, t('索引', 'Index'), () => this.app.workspace.openLinkText(e.owner, ''));
    button(actions, t('稍后', 'Later'), () => {
      this.skipped.add(e.path);
      this.selected = '';
      this.render();
    });
    const picker = el.createEl('select');
    picker.createEl('option', { text: t('跳转到…', 'Jump to…'), value: '' });
    for (const x of matches) picker.createEl('option', { text: x.path, value: x.path });
    picker.onchange = () => {
      this.selected = picker.value;
      this.render();
    };
  }
}
class Settings extends PluginSettingTab {
  constructor(public p: IndexPlugin) {
    super(p.app, p);
  }
  display() {
    const el = this.containerEl,
      p = this.p;
    el.empty();
    el.addClass('sp-dialog');
    el.createEl('h3', { text: t('内容索引', 'Folder indexes') });
    button(el, t('打开整理中心', 'Open organizer'), () => p.open());
    let exclude = p.state.excluded,
      reminders = p.state.reminders,
      ignore = p.state.ignore;
    field(
      el,
      t('排除目录（逗号分隔）', 'Excluded folders (comma separated)'),
      exclude.join(', '),
      (v) => (exclude = list(v)),
    );
    field(
      el,
      t('忽略的每日区块标识', 'Daily block identifiers to ignore'),
      ignore.join(', '),
      (v) => (ignore = list(v)),
    );
    field(el, t('整理提醒', 'Review reminders'), reminders, (v) => (reminders = v as State['reminders']), {
      off: t('关闭', 'Off'),
      daily: t('每天', 'Daily'),
      weekly: t('每周', 'Weekly'),
    });
    const actions = el.createDiv({ cls: 'sp-actions' });
    button(
      actions,
      t('保存', 'Save'),
      async () => {
        exclude.forEach(checkPath);
        const changed =
          JSON.stringify(exclude) !== JSON.stringify(p.state.excluded) ||
          JSON.stringify(ignore) !== JSON.stringify(p.state.ignore);
        await p.persist({
          ...p.state,
          excluded: exclude,
          ignore,
          reminders,
          scopes: changed ? p.state.scopes.map((s) => ({ ...s, auto: false })) : p.state.scopes,
        });
        if (changed) {
          for (const x of p.state.entries) p.dirty.add(x.path);
        }
        if (changed) new Notice(t('范围变动，重新预览后启用维护', 'Scope changed. Preview again to resume.'));
      },
      true,
    );
    const size = el.createEl('p');
    void p.store
      .size()
      .then((n) => size.setText(n + ' KiB'))
      .catch(report);
    button(actions, t('清理扫描缓存', 'Clear scan cache'), async () => {
      await p.persist({
        ...p.state,
        entries: p.state.entries.map((e) => ({ ...e, size: undefined, mtime: undefined })),
      });
      this.display();
    });
  }
}
