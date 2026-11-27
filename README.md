# dsh-delivery-tree

DSH 收尾「交付面板」的目录树形态：把 **已编辑 N 个文件** 的平铺列表换成可展开的目录树，
交付文件卡片保留 60px 卡片形态并加「本轮也改动过」互指标记。纯 Client 半插件，Host 零改动。

仓库：<https://github.com/wlxms/dsh-delivery-tree> · 属于 [DSH Coding Suite](https://github.com/wlxms/dsh-coding-suite)

![浅色](test/harness/shot-light.png)

## 它改了什么

| 表面 | 之前 | 现在 |
|---|---|---|
| 改动文件 | 一行一个文件，折叠 4 个文件 | 目录树：目录行带 `N 个文件` 与聚合 `+a −d`，单链目录压缩成一行，≤4 文件的目录默认展开，8 行预算，点目录下钻 |
| 交付文件 | 60px 双列卡片 | 不变；图标角上多一个小圆点表示「本轮也改动过」 |
| 两者关系 | 两处各画一套 | 树里的文件行打「交付」标 |
| 键盘 | 只能 Tab | `↑↓←→ Home End Enter Space` 走完整棵树，`role="tree"` + roving tabindex |

同一轮 9 个文件：默认 8 行、卡片 325px；展开全树 15 行。目录行与文件行都是 28px（触控 44px），
颜色只使用 `--dsw-alias-*` 语义 token，明暗主题都跟着宿主走。

## 依赖与边界（重要）

本插件是**纯浏览器 UI**，刻意复用内置 `@deepseek-ai/dsh-client-ui-deliverables` 已经提供的东西：

| 复用项 | 用途 |
|---|---|
| `turn.data.get("deliverables")` | 本轮的 `changes.seq` 与 `presented[]`（路径、seq、index、说明） |
| `GET /api/changes.summary?sessionId&seq` | 改动文件列表（`path` / `display` / `added` / `deleted` / `binary`） |
| `POST /api/present.open?sessionId&seq&index` | 用默认应用打开交付文件 |
| `GET /api/present.host` | Host 桌面能力（不可用时隐藏原生打开） |
| `dsh-resource://changes-review/session/<id>/<seq>/<turn>` | 右侧栏 review tab（类型由内置插件注册） |

因此 **内置插件必须保持挂载**。它被禁用时本插件拿不到 turn data，整块不渲染（不报错）。

`conversation.chat.turnTail` 是 `list` 槽，无法遮蔽已有条目，所以内置那两张卡由两条 CSS 规则隐藏：

```css
[data-changed-files]{display:none!important}            /* 内置改动卡片 */
div:has(> [data-presented-files-row]){display:none!important} /* 内置交付区（连同折叠/状态行） */
```

选择器失效时是**多显示一份**（fail-open），不会把面板弄没。

## 装法

```powershell
# 从仓库装（公开）
git clone https://github.com/wlxms/dsh-delivery-tree.git D:/dsh-mydsh/dsh-delivery-tree
dsh plugin --profile web add D:/dsh-mydsh/dsh-delivery-tree
```

本机当前的装法：包已经装进 `profiles/web`（`link:` 到本仓库 + 写进 `dsh.profile.bundles`）。手动重装等价于：

```powershell
$profile = "$env:APPDATA\dsh-desktop\harness\profiles\web"
# 1) 让 profile 能解析到包
New-Item -ItemType Junction -Path "$profile\node_modules\dsh-delivery-tree" `
  -Target "D:\dsh-mydsh\dsh-coderef\dsh-delivery-tree"
# 2) dependencies 里加一条 link:，dsh.profile.bundles 里加 "dsh-delivery-tree"
#    然后重启 DSH Desktop
```

也可以走官方入口（如果本机有 `dsh` CLI）：

```powershell
dsh plugin --profile web add D:/dsh-mydsh/dsh-coderef/dsh-delivery-tree
```

> **生效时机**：客户端模块表在启动时组合，新增插件行需要重启一次 DSH Desktop。
> 重启后打开 GUI，收尾回合的交付面板即由本插件渲染。

## 验证

**已在真实 GUI 里跑通**（隔离实例：同一份 DSH 0.2.1-rc.2 宿主，独立 `DSH_HOME`，从 `__DSH_BOOT__` 携带本插件到浏览器）：

| 证据 | 结果 |
|---|---|
| `__DSH_BOOT__.entries` 含 `dsh-delivery-tree`（inject: ui-slots / locale / ui-sidebar-right） | ✅ |
| 该实例提供客户端 bundle（`plugins/??dsh-delivery-tree/client.js&rev=…`） | ✅ 200 / 45 KB |
| 真跑一轮 Agent（创建 `icon-demo/a.ts`、`b.md`、`c.json`） | ✅ `/api/changes.summary` 200 |
| 收尾面板 | ✅ 目录树 + 图标：`icon-demo`（3 个文件 +3 −0）→ `a.ts` / `b.md` / `c.json`，目录用文件夹图标（开/合两态），文件用 `FileTypeIcon` 的 16px 全彩分类图形 |
| 内置平铺卡片 | ✅ `display:none`，高度 0 |

![真实 GUI](test/harness/gui-icons.png)

自动化验证：

```powershell
# ① 契约 + 纯函数 + 挂载：74 条断言，零依赖
node dsh-delivery-tree/test/run.mjs

# ② 组件验收台：真实 React 18 + 真实 Chrome（Playwright 驱动），18 条断言 + 明暗截图
node dsh-delivery-tree/test/harness/build.mjs   # 从 app.asar 取 React 开发版
node dsh-delivery-tree/test/harness/drive.mjs
```

重启后还可以做两条人工确认：

1. 页面源码里的 `window.__DSH_BOOT__` 含 `"id":"dsh-delivery-tree"`（或在其 `url` 指向的 `plugins/??dsh-delivery-tree/client.js&rev=…` 上返回 200）；
2. 让 Agent 改几个文件后收尾，面板出现目录树（而不是平铺列表），点目录可开合、点文件打开右侧栏 review。

## 结构

```
dsh-delivery-tree/
├─ package.json          # dsh.client.platform=web + dsh.bundle.patch
├─ dsh.plugin.json       # 插件清单
├─ cordis.patch.yml      # 往 profile 插一行（id: delivery-tree）
├─ lib/index.js          # Host 半：占位（纯 Client 插件，Host 无事可做）
├─ lib/client.js         # 全部 UI：树构建 / 渲染 / 交互 / 样式 / 字典
├─ test/run.mjs          # 契约 + 纯函数 + 挂载测试
└─ test/harness/         # 组件验收台（真实 React + Playwright）
```

`lib/client.js` 内部分四层：

1. **纯函数**：`splitDisplay` / `buildForest` / `visibleRows` / `presentedBefore`——树构建、聚合、压缩、排序，不依赖 React，可单测；
2. **数据**：summary 路由缓存、present.host 元数据、present.open 请求；
3. **组件**：`ChangedTreeCard`（树）/ `CardHeader` / `PresentedCard` / `PresentedSection` / `DeliveryTreeTail`（入口）；
4. **挂载**：注入样式、注册字典、`slots.inject("conversation.chat.turnTail")`。

## 规则速查

| 项 | 规则 |
|---|---|
| 路径归一 | `\` → `/`，折叠 `//`，丢弃 `.`，保留 `..`（工作区在仓库子目录时它是真目录段） |
| 三种根 | 相对 cwd（隐式工作区根）/ `~/…` / 绝对路径（`C:` 或 `/`） |
| 根行 | 只有一个工作区根时不渲染根行；出现外部根（`~`、盘符、`..`）时才渲染，并始终展开 |
| 压缩 | 唯一子节点仍是目录时合并成一行，末段常显、祖先段省略号，`title` 给完整链 |
| 聚合 | 目录的 `+a −d` 为后代之和；目录不显示「二进制」（文件才显示） |
| 排序 | 目录在前、文件在后，各自按 code-unit；根之间保持记录顺序 |
| 预算 | 默认 8 个可见行（目录行也计数）；≤4 个文件的目录默认展开；手动开合后不再裁剪 |
| 行点击 | 目录 = 开合；文件 = 打开右侧栏 review 并选中该文件（沿用 summary 的原始下标） |
| 行高 | 28px（`pointer:coarse` 44px）；行内 16px 图标，信息密度接近文件管理器 |
| 无障碍 | `role="tree"` / `treeitem`、`aria-expanded`、`aria-level`、roving tabindex、焦点在重渲染后恢复 |

## 已知限制

- **需要重启一次**：客户端模块表在启动时组合，运行期新增插件行不会被扫描（`/plugins/...` 仍 404）。
- **依赖内置插件**：见上；禁用 `ui-deliverables` 会让本插件静默不渲染。
- **没有 diff hover**：悬停文件行只提示「在侧边栏预览」，本轮改动需要点开右侧栏 review。这是有意的——hover 浮层要和整卡点击抢手势。
- **不做卡内滚动、不做虚拟滚动**：折叠 + 下钻已把首屏压到 8 行；超过 500 行再考虑。
- **不改 Host 协议**：因此 `scope`（workspace/repo/home/absolute）仍由前端从 `display` 嗅探，而不是 Host 直给。

## 开发

改 `lib/client.js` 后刷新 GUI 即生效（客户端模块按需加载）；若开着 `pnpm run dev:web`，client-hmr 会推送重建帧。
本仓库没有构建步骤：`lib/client.js` 是手写的 `window.__ModuleLoader__.load({ id, factory })` 包裹，零依赖、零编译。





