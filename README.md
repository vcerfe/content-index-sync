# Content Index Sync 用户手册

Content Index Sync 是 Obsidian 桌面端内容索引维护插件。它扫描纳入管理的 Markdown 笔记，为每篇笔记确定唯一的所有者索引，维护各级 `内容索引.md`，并把新增、修改、移动和删除转化为可人工处理的任务。

插件不会自动生成最终摘要。它负责发现变化、维护索引骨架、保留既有摘要、生成任务和验证结构；用户或大模型负责阅读笔记并填写准确摘要。

## 1. 运行要求与启用

- Obsidian 桌面端，最低版本 `1.5.0`。
- 系统能够执行 Python。默认命令为 `python`，可在插件设置中修改。
- 插件目录为 `.obsidian/plugins/content-index-sync/`。
- Python 引擎为 `.obsidian/plugins/content-index-sync/engine/content_index.py`。

插件启用后会在左侧功能区、命令面板、状态栏和设置页提供操作入口。

## 2. 插件维护的文件

| 文件 | 用途 |
|---|---|
| `内容索引.md` | 面向用户的导航、标题、链接和摘要 |
| `runtime/state.json` | 源笔记 hash、所有者索引、状态和索引拓扑 |
| `runtime/tasks.json` | 供任务面板和大模型读取的结构化任务 |
| `runtime/TODO.md` | 便于人工查看的待整理清单 |
| `runtime/obsidian-plugin.log` | 插件执行命令、输出和错误日志 |
| `runtime/backups/` | 重置摘要等操作创建的恢复备份 |

`runtime/` 含本地路径、hash 和任务信息。进行 Git 提交、同步或发布前必须分别检查忽略规则和实际跟踪状态，不能仅凭目录用途假定它没有被跟踪。

## 3. 索引结构

### 3.1 托管区块

插件只稳定改写以下区块：

```md
<!-- INDEX:BEGIN children -->
<!-- INDEX:END children -->

<!-- INDEX:BEGIN notes -->
<!-- INDEX:END notes -->
```

区块外的介绍、说明和其他手写内容会保留。托管区块内的条目会在同步时重排或重写，不应在其中加入与索引条目无关的长篇内容。

### 3.2 自适应稀疏索引

索引拓扑从目录树底部向上计算：

- 仓库根索引和已经存在的 `内容索引.md` 始终保留。
- 一个目录需要承载的源笔记和最近下级索引入口总数大于 4 时，该目录需要索引。
- 笔记从所在文件夹到所有者索引最多上浮 2 层；继续上浮会超过限制时，在当前目录创建索引。
- 每篇源笔记只有一个详细所有者索引。
- 父索引链接最近的下级索引，不重复收录下级索引已经拥有的笔记。
- 低于负载阈值的现有索引不会自动删除。
- 没有独立索引的中间目录仍会作为三级标题显示，跨目录笔记不会失去目录语义。

### 3.3 索引状态标识

| 标识 | 含义 | 处理方式 |
|---|---|---|
| `INDEX_TODO` | 新笔记或尚未整理的条目 | 阅读全文后写入标题、摘要和评估信息 |
| `INDEX_REVIEW` | 源笔记 hash 已变化 | 复核旧摘要；准确则删除前缀，不准确则重写 |
| `INDEX_MISSING` | 原路径上的源笔记不存在 | 判断移动、误删或确认删除，不得直接清理 |
| `INDEX_MOVED?` | 疑似移动或重命名 | 核对候选新路径是否为同一篇笔记 |
| `INDEX_PRIVATE` | 私密内容占位 | 仅在获得私密内容维护授权后处理 |

## 4. 自动运行

### 4.1 每日完整同步

Obsidian 布局首次就绪后，插件等待设置中的启动延迟；如果当天尚未自动同步，就执行一次完整同步。默认命令参数为：

```text
sync --migrate --write --todo-report
```

每日同步会检测新增、内容修改、缺失、移动和索引拓扑变化。

### 4.2 启动和文件事件检查

如果当天已经完成每日同步，插件会在启动时进行一次轻量索引候选检查。Markdown 文件新增、删除或重命名后也会触发同类检查，默认参数为：

```text
sync --migrate --write --todo-report --only-if-index-candidate
```

该检查只在稀疏拓扑需要新建 `内容索引.md` 时写入。普通正文修改不会触发文件事件检查，需要等待下一次每日同步或手动同步。

## 5. 左侧功能区

| 按钮 | 完整行为 |
|---|---|
| 同步内容索引 | 完整检测新增、修改、移动、删除、排除目录和拓扑变化，更新索引、状态与任务报告 |
| 查看待整理索引 | 打开任务面板，按所有者索引文件夹折叠，组内按最新任务优先排列 |
| 整理下一个索引条目 | 按任务顺序打开下一篇源笔记，并记住当前处理位置 |
| 重置索引整理位置 | 清空任务游标，下次从当前任务列表第一项开始 |
| 打开当前笔记的内容索引 | 打开当前 Markdown 笔记对应的所有者索引 |
| 同步当前文件夹索引 | 仅同步当前笔记所在文件夹的作用域，不刷新范围外的父级导航 |
| 验证内容索引 | 检查覆盖、唯一所有权、位置、上浮层数、链接和管理区块 |
| 查看缺失索引项 | 打开任务面板，在缺失项中逐条或按缺失目录组确认删除 |
| 打开内容索引日志 | 查看最近一次及历史执行输出 |

## 6. 命令面板

命令面板包含：

- 同步内容索引
- 同步当前文件夹内容索引
- 验证内容索引
- 显示内容索引待整理面板
- 整理下一个内容索引条目
- 重置内容索引整理位置
- 重置所有内容索引摘要
- 打开当前笔记的内容索引
- 显示内容索引待整理清单
- 打开内容索引日志

“显示内容索引待整理清单”打开生成的 `runtime/TODO.md`；任务面板读取结构化的 `runtime/tasks.json`，适合逐项操作。

## 7. 任务面板

任务面板按 `task_changed_at`、`first_seen_at` 和 `last_seen` 计算任务时间，最新产生或变化的任务优先。

每条任务显示：

- 标题、源笔记路径和所有者索引路径。
- 状态、产生原因和处理提示。
- 源笔记、所有者索引和疑似移动目标的打开按钮。
- `INDEX_MISSING` 的“确认已删除”按钮。

每个所有者索引分组还提供“打开索引”和“同步此文件夹”，用于集中处理同一索引下的多条任务。面板工具栏支持完整同步、整理下一个、重置整理位置和验证，并可统一展开或折叠分组。

缺失任务会按原所属目录二次分组。只有确认整组文件确实被删除时，才能使用“确认整组已删除”；文件夹改名或移动不能按删除处理。

“整理下一个”只打开源笔记，不会同时打开索引，也不表示该任务已经完成。阅读后使用任务的“索引”按钮或“打开当前笔记的内容索引”进入对应索引。

## 8. 文件打开方式

| 设置 | 行为 |
|---|---|
| 覆盖当前标签页 | 复用当前 Obsidian 标签页，默认值 |
| 新标签页 | 在当前标签组中新建标签页 |
| 右侧分屏 | 在右侧分屏中打开目标文件 |

该设置同时影响插件打开源笔记、索引、报告和日志的方式。

状态栏显示最近任务的 `未运行`、`运行中`、`成功` 或 `失败` 状态。失败时以日志和失败输出弹窗中的实际 Python 错误为准。

## 9. 排除目录

设置页可以通过目录浏览、面包屑和路径搜索添加排除目录。规则作用于选定目录及全部后代，仓库根目录不能排除。

首次加入排除规则后，插件会先预览：

- 将删除的 `内容索引.md`。
- 将从祖先索引移除的笔记条目。
- 将移除的子索引入口。
- 将从运行时状态移除的记录。

用户确认后才执行完整清理。如果排除目录仍有待清理内容，局部同步会停止并要求改用完整同步，因为清理可能同时影响作用域外的祖先索引。移除排除规则后，下一次完整同步会按照当前稀疏拓扑重新纳入该目录。

## 10. 新增、修改、移动和删除的使用流程

### 10.1 新增笔记

1. 执行完整同步。
2. 打开待整理面板并找到 `INDEX_TODO`。
3. 再次同步，让重命名、元数据和 hash 变化收敛到当前路径。
4. 阅读最终版本，在所有者索引中替换 `INDEX_TODO` 为真实摘要。
5. 再次同步并验证。

### 10.2 修改笔记

1. 执行完整同步。
2. 找到 `INDEX_REVIEW`。
3. 阅读修改后的完整笔记并核对旧摘要。
4. 摘要仍准确时只删除 `INDEX_REVIEW：` 前缀；不准确时重写摘要。
5. 再次同步并验证。

### 10.3 移动或重命名

内容 hash 唯一匹配时，引擎会识别旧路径和新路径并保留摘要。出现 `INDEX_MOVED?` 或高度可信候选时，先核对内容，再决定是否接受移动关系。路径变化与正文修改同时发生时，自动 hash 匹配可能失效，应先完成纯移动同步，再修改内容。

### 10.4 删除笔记

1. 同步并查看 `INDEX_MISSING`。
2. 先检查高度可信移动候选。
3. 确认单篇已删除后点击“确认已删除”。
4. 仅在整个缺失目录均确认删除时使用整组确认。
5. 再次验证。

确认删除只会移除索引条目和运行时状态，不会删除任何仍存在的源文件。

## 11. 同步保护与摘要重置

普通同步包含两类写入保护：

- `large_todo_reset`：阻止大量既有摘要被意外降级为 `INDEX_TODO`。阈值为 25 条与现存源笔记数量 10% 中较大者。
- `child_todo_reset`：阻止既有子索引介绍被意外降级为 `INDEX_TODO`。

遇到保护错误时应检查状态、索引和排除配置，不能直接绕过。

“重置所有内容索引摘要”是单独的显式操作。执行前会在 `runtime/backups/` 备份状态、任务文件和现有索引，然后：

- 将所有仍存在源笔记的摘要重置为 `INDEX_TODO`。
- 将托管区块中的子索引介绍重置为 `INDEX_TODO`。
- 保留 `INDEX_MISSING`。
- 不创建或删除 `内容索引.md`。
- 不改写托管区块外内容。

## 12. 设置页

设置页允许调整：

- 每日自动同步开关和启动延迟。
- 新增、删除、重命名后的自动索引检查及防抖延迟。
- 排除目录列表。
- Python 命令和引擎脚本路径。
- 状态文件路径。
- 手动同步、每日同步和自动检查参数。
- 文件打开方式。

设置页还提供同步、打开任务清单、打开日志、重置任务位置和验证按钮。修改命令参数前应先阅读开发手册，确保全局参数位于子命令之前，并保留当前排除目录行为。

## 13. 命令行

以下命令从仓库根目录执行。插件会自动把设置中的排除目录转换为重复的 `--exclude <目录>` 参数；手动使用命令行时必须自行传入相同参数，才能得到与插件一致的范围。

```powershell
python .obsidian/plugins/content-index-sync/engine/content_index.py scan
python .obsidian/plugins/content-index-sync/engine/content_index.py sync --migrate --write --todo-report
python .obsidian/plugins/content-index-sync/engine/content_index.py validate
python .obsidian/plugins/content-index-sync/engine/content_index.py todo --write
python .obsidian/plugins/content-index-sync/engine/content_index.py check-indexes --json
python .obsidian/plugins/content-index-sync/engine/content_index.py preview-exclusions --json
python .obsidian/plugins/content-index-sync/engine/content_index.py reset-summaries
python .obsidian/plugins/content-index-sync/engine/content_index.py prune-missing --path "相对路径.md"
python .obsidian/plugins/content-index-sync/engine/content_index.py migrate
python .obsidian/plugins/content-index-sync/engine/content_index.py self-test
```

全局参数必须写在子命令之前：

```powershell
python .obsidian/plugins/content-index-sync/engine/content_index.py --scope "Diary/2026/08" --exclude "某目录" sync --migrate --write --todo-report
```

默认不写入。只有带 `--write` 的 `sync`、`todo`、`migrate`、`reset-summaries`、`prune-missing` 等写入形式会改变文件。
