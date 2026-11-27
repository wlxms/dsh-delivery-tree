window.__ModuleLoader__.load({
	id: "dsh-delivery-tree",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		/**
		 * dsh-delivery-tree — Client 半（浏览器 / DSH Web GUI）
		 *
		 * 把收尾回合的「交付面板」换成目录树形态：
		 *
		 *   ① 改动文件卡片：目录树（单链压缩 / 目录聚合 / ≤4 文件目录默认展开 / 8 行预算 /
		 *      逐级下钻 / 键盘与 ARIA tree）。点击叶子 = 在右侧栏打开本轮 review 并选中该文件。
		 *   ② 交付文件卡片：保留 60px 卡片形态（说明 + 原生打开），与本轮改动互指（小圆点）。
		 *   ③ 隐藏内置 `ui-deliverables` 的两张卡（见 CSS 段注释），避免同一面板出现两遍。
		 *
		 * 数据来源刻意复用内置插件已经注册的凭据化路由与 turn data，不新增 Host 协议：
		 *   · turn.data.get("deliverables") → { changes?: { seq }, presented?: [{ path, seq, index, description }] }
		 *   · GET  /api/changes.summary?sessionId&seq      → { turn, files[], total, added, deleted }
		 *   · POST /api/present.open?sessionId&seq&index   → 用默认应用打开交付文件
		 *   · GET  /api/present.host                       → { name, available, fileManager }
		 *   · dsh-resource://changes-review/session/<id>/<seq>/<turn> → 右侧栏 review tab（内置注册的类型）
		 *
		 * 因此本插件的运行前提是 `@deepseek-ai/dsh-client-ui-deliverables` 仍然挂载；它缺失时
		 * 拿不到 turn data，本插件整体不渲染（不报错、不影响 GUI 其余部分）。
		 *
		 * @module dsh-delivery-tree/client
		 */

		const React = require("react");
		const { jsx, jsxs } = require("react/jsx-runtime");
		const primitives = require("@deepseek-ai/dsh-client-ui-primitives");

		const { useEffect, useMemo, useRef, useState, useCallback } = React;

		/** Client 半要求的 DSH Client 服务（sidebarRight 走惰性 inject；缺失时降级为聊天内预览）。 */
		const inject = ["slots", "locale"];

		/** locale 命名空间。 */
		const NS = "delivery-tree";

		/** 收尾槽位与本站位 id。 */
		const TAIL_SLOT = "conversation.chat.turnTail";
		const ENTRY_ID = "dsh-delivery-tree";

		/** 凭据化路由（文档相对形式，与内置插件一致）。 */
		const SUMMARY_ROUTE = "api/changes.summary";
		const PRESENT_OPEN_ROUTE = "api/present.open";
		const PRESENT_HOST_ROUTE = "api/present.host";

		/** 右侧栏 review tab 的地址前缀（类型由内置插件注册）。 */
		const REVIEW_ADDRESS = "dsh-resource://changes-review/session/";

		/** 折叠预算：可见行数上限（目录行也计数）。 */
		const BUDGET_ROWS = 8;

		/** 子树文件数不超过该值的目录默认展开（首屏既有结构又有内容）。 */
		const AUTO_OPEN_MAX = 4;

		/** 交付卡片超过该数量时折叠。 */
		const PRESENTED_COLLAPSE = 4;

		/** 原生打开成功的反馈保留时长（与内置卡片一致）。 */
		const SUCCESS_HOLD_MS = 5000;

		/** 与内置卡片相同的分隔符归一：Windows 路径也能进入同一棵树。 */
		function normalizePath(raw) {
			let path = String(raw === undefined || raw === null ? "" : raw).replace(/\\/g, "/");
			while (path.indexOf("//") !== -1) path = path.replace(/\/{2,}/g, "/");
			if (path.slice(0, 2) === "./") path = path.slice(2);
			return path;
		}

		/** 去掉空段与 `.`，保留 `..`（工作区在仓库子目录时它是真实的目录段）。 */
		function segmentsOf(rest) {
			const out = [];
			for (const part of rest.split("/")) {
				if (part === "" || part === ".") continue;
				out.push(part);
			}
			return out;
		}

		/**
		 * 把一条 `display` 路径拆成根 + 段。
		 * @param raw - Host 提供的展示路径（相对 cwd / `~/…` / 绝对路径）。
		 * @returns 根标识、根标签与路径段；空路径返回 null。
		 */
		function splitDisplay(raw) {
			const path = normalizePath(raw);
			if (path === "" || path === ".") return null;
			if (path === "~") return { rootKey: "home", rootLabel: "~", segs: [] };
			if (path.slice(0, 2) === "~/") return { rootKey: "home", rootLabel: "~", segs: segmentsOf(path.slice(2)) };
			const drive = /^([A-Za-z]):\//.exec(path);
			if (drive !== null) {
				return { rootKey: "abs", rootLabel: `${drive[1].toUpperCase()}:`, segs: segmentsOf(path.slice(drive[0].length)) };
			}
			if (path.charAt(0) === "/") return { rootKey: "abs", rootLabel: "/", segs: segmentsOf(path.slice(1)) };
			return { rootKey: "ws", rootLabel: "", segs: segmentsOf(path) };
		}

		/** 目录节点。 */
		function dirNode(id, name, rootKey) {
			return { id, kind: "dir", name, rootKey, children: [], added: 0, deleted: 0, count: 0, binary: false };
		}

		/** 文件节点。`index` 是 summary.files 里的原始下标，review 定位用它。 */
		function fileNode(id, name, entry) {
			return {
				id,
				kind: "file",
				name,
				children: [],
				added: entry.added || 0,
				deleted: entry.deleted || 0,
				count: 1,
				binary: entry.binary === true,
				oversized: entry.oversized === true,
				display: entry.display || entry.path,
				index: entry.index,
			};
		}

		/** 目录在前、文件在后，同类按 code-unit（与 git 列序一致）。 */
		function compareNodes(a, b) {
			if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
			return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
		}

		/** 自底向上聚合：改动量、后代文件数、是否含二进制。 */
		function aggregate(node) {
			if (node.kind === "file") return node;
			node.added = 0;
			node.deleted = 0;
			node.count = 0;
			node.binary = false;
			for (const child of node.children) {
				aggregate(child);
				node.added += child.added;
				node.deleted += child.deleted;
				node.count += child.count;
				node.binary = node.binary || child.binary;
			}
			return node;
		}

		/** 单链压缩：唯一子节点仍是目录时合并成一行。 */
		function compress(node) {
			node.children = node.children.map(compress);
			if (node.kind === "dir" && node.children.length === 1 && node.children[0].kind === "dir") {
				const only = node.children[0];
				return /** @type {any} */ ({
					...only,
					name: node.name === "" ? only.name : `${node.name}/${only.name}`,
					rootKey: node.rootKey,
					isRoot: node.isRoot === true,
					merged: true,
				});
			}
			return node;
		}

		/**
		 * 由 summary 的文件列表建森林。
		 * @param files - 带 `index` 的 summary 文件记录。
		 * @returns 根节点数组（只有一个工作区根时由调用方跳过根行）。
		 */
		function buildForest(files) {
			const roots = new Map();
			for (const entry of files || []) {
				const split = splitDisplay(entry.display || entry.path);
				if (split === null) continue;
				let root = roots.get(split.rootKey);
				if (root === undefined) {
					root = dirNode(split.rootKey, split.rootLabel, split.rootKey);
					root.isRoot = true;
					roots.set(split.rootKey, root);
				}
				let node = root;
				for (let i = 0; i < split.segs.length - 1; i += 1) {
					const seg = split.segs[i];
					let next = null;
					for (const child of node.children) {
						if (child.kind === "dir" && child.name === seg) {
							next = child;
							break;
						}
					}
					if (next === null) {
						next = dirNode(`${node.id}/${seg}`, seg, node.rootKey);
						node.children.push(next);
					}
					node = next;
				}
				if (split.segs.length === 0) continue;
				const name = split.segs[split.segs.length - 1];
				node.children.push(fileNode(`${node.id}/${name}`, name, entry));
			}
			const forest = [...roots.values()];
			for (const root of forest) {
				root.children.sort(compareNodes);
				aggregate(root);
			}
			const compressed = forest.map(compress);
			// 只有一个工作区根时不渲染根行——但根与唯一子目录压缩成一条链时例外：
			// 那条链（`packages/app/src` 之类）本身就是结构，跳过它会丢掉全部前缀。
			const only = compressed.length === 1 ? compressed[0] : null;
			const singleWorkspaceRoot = only !== null && only.rootKey === "ws" && only.merged !== true;
			return { forest: compressed, singleWorkspaceRoot };
		}

		/**
		 * 按开合判定展开可见行。
		 * @param built - {@link buildForest} 的返回值。
		 * @param isOpen - 目录是否展开。
		 * @returns 扁平化的可见行（`parentId` 供 ← 回到父级）。
		 */
		function visibleRows(built, isOpen) {
			const rows = [];
			const walk = (node, depth, parentId) => {
				rows.push({ node, depth, parentId });
				if (node.kind !== "dir") return;
				if (!isOpen(node)) return;
				for (const child of node.children) walk(child, depth + 1, node.id);
			};
			for (const root of built.forest) {
				if (built.singleWorkspaceRoot && root.kind === "dir") {
					for (const child of root.children) walk(child, 0, root.id);
				} else {
					walk(root, 0, null);
				}
			}
			return rows;
		}

		/** 小目录默认展开；大目录收起，只给聚合与文件数。 */
		function autoOpen(node) {
			return node.kind === "dir" && node.count <= AUTO_OPEN_MAX;
		}

		/** 交付集合的匹配键（Windows 语义下大小写不敏感）。 */
		function keyOf(path) {
			return normalizePath(path).toLowerCase();
		}

		/**
		 * 收起重复声明，只保留收尾回复之前最近的一次。
		 * @param list - turn data 的 presented 记录。
		 * @param closeSeq - 收尾节点的 seq。
		 * @returns 按路径去重后的交付文件。
		 */
		function presentedBefore(list, closeSeq) {
			const byPath = new Map();
			for (const file of list || []) {
				if (!file || typeof file.path !== "string" || file.path === "") continue;
				if (!(file.seq < closeSeq)) continue;
				byPath.set(keyOf(file.path), file);
			}
			return [...byPath.values()];
		}

		/** 校验 summary 路由的返回：缺字段就当读失败，宁可不显示也不渲染半条数据。 */
		function isSummary(value) {
			if (typeof value !== "object" || value === null) return false;
			if (!Array.isArray(value.files)) return false;
			if (typeof value.turn !== "number" || typeof value.total !== "number") return false;
			return value.files.every(
				(file) =>
					typeof file === "object" &&
					file !== null &&
					typeof file.path === "string" &&
					typeof file.display === "string" &&
					Number.isFinite(file.added) &&
					Number.isFinite(file.deleted),
			);
		}

		//#region 数据读取（路由缓存 + 原生打开）

		/** summary 读取状态：url → 记录 / "loading" / "missing" / "error"。 */
		const summaryCache = new Map();
		const summaryListeners = new Set();
		let summaryPending = new Set();

		/** 清空跨连接缓存（连接替换后旧 Host 可能已不再提供这些记录）。 */
		function resetCaches() {
			summaryCache.clear();
			summaryPending = new Set();
			hostCache = null;
			hostPending = null;
			for (const listener of summaryListeners) listener();
		}

		function summaryUrl(sessionId, seq) {
			return `${SUMMARY_ROUTE}?${new URLSearchParams({ sessionId, seq: String(seq) })}`;
		}

		/**
		 * 读取一条 summary；同一 URL 在"已成功 / 明确缺失"时不再重复请求。
		 * @param url - {@link summaryUrl} 的结果。
		 */
		async function loadSummary(url) {
			if (url === null || url === undefined) return;
			const current = summaryCache.get(url);
			if (current !== undefined && current !== "error") return;
			if (summaryPending.has(url)) return;
			summaryPending.add(url);
			summaryCache.set(url, "loading");
			for (const listener of summaryListeners) listener();
			let next = "error";
			try {
				const response = await fetch(url);
				if (response.status === 404) next = "missing";
				else if (response.ok) {
					const value = await response.json();
					next = isSummary(value) ? value : "error";
				}
			} catch (error) {
				next = "error";
			}
			summaryPending.delete(url);
			summaryCache.set(url, next);
			for (const listener of summaryListeners) listener();
		}

		/** 桌面能力元数据：null = 未知，'error' = 读失败，对象 = 读成功。 */
		let hostCache = null;
		let hostPending = null;

		/** 读取一次 Host 桌面信息。 */
		async function loadHost() {
			if (hostPending !== null) return hostPending;
			hostPending = (async () => {
				let next = "error";
				try {
					const response = await fetch(PRESENT_HOST_ROUTE);
					if (response.ok) {
						const value = await response.json();
						if (
							typeof value === "object" &&
							value !== null &&
							typeof value.name === "string" &&
							typeof value.available === "boolean"
						) {
							next = { name: value.name, available: value.available, fileManager: value.fileManager ?? null };
						}
					}
				} catch (error) {
					next = "error";
				}
				hostCache = next;
				hostPending = null;
				for (const listener of hostListeners) listener();
				return next;
			})();
			return hostPending;
		}

		const hostListeners = new Set();

		/** 用默认应用打开一条交付声明。 */
		async function openPresentedFile(sessionId, file, action) {
			const query = new URLSearchParams({ sessionId, seq: String(file.seq), index: String(file.index) });
			if (action === "reveal") query.set("action", "reveal");
			try {
				const response = await fetch(`${PRESENT_OPEN_ROUTE}?${query.toString()}`, { method: "POST" });
				if (response.ok) return "ok";
				return response.status === 422 ? "unavailable" : "error";
			} catch (error) {
				return "error";
			}
		}

		//#endregion

		//#region 组件

		const FileTypeIcon = primitives.FileTypeIcon;
		const IconChevronDown = primitives.IconChevronDownOutlineRegular;
		const IconChevronUp = primitives.IconChevronUpOutlineRegular;
		const IconChevronRight = primitives.IconChevronRightOutlineRegular;
		const IconFolderOpen = primitives.IconFolderOpenRegular;
		const IconFolderClose = primitives.IconFolderCloseRegular;
		const IconExternal = primitives.IconRightUpOutlineRegular;

		const GROUPED = new Intl.NumberFormat("en-US");

		/** 本地化失败时的中文回退（locale 服务不可用也不会抛）。 */
		function makeTranslator(ctx) {
			let bound = null;
			try {
				if (ctx !== undefined && ctx.locale !== undefined && typeof ctx.locale.bind === "function") bound = ctx.locale.bind(NS);
			} catch (error) {
				bound = null;
			}
			return (key, vars) => {
				if (typeof bound === "function") {
					try {
						const text = bound(key, vars);
						if (typeof text === "string" && text !== "") return text;
					} catch (error) {
						/* 回退到内置字典 */
					}
				}
				const template = DICT.zh[key] === undefined ? key : DICT.zh[key];
				if (vars === undefined) return template;
				return template.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])));
			};
		}

		/** 改动量：`+a −d`，二进制 / 过大只给状态词。 */
		function countsOf(node, t, asDir) {
			if (asDir !== true && node.binary === true) return jsx("span", { className: "dtree-count", children: t("changes.binary") });
			if (asDir !== true && node.oversized === true) return jsx("span", { className: "dtree-count", children: t("changes.oversized") });
			return jsxs("span", { className: "dtree-count", children: [
				jsx("span", { className: "dtree-add", children: `+${GROUPED.format(node.added)}` }),
				jsx("span", { className: "dtree-del", children: `−${GROUPED.format(node.deleted)}` }),
			] });
		}

		/** 链名拆成「祖先段 + 末段」：末段常显，祖先段省略号截断。 */
		function chainParts(name) {
			const at = name.lastIndexOf("/");
			if (at === -1) return { anc: "", leaf: name };
			return { anc: name.slice(0, at + 1), leaf: name.slice(at + 1) };
		}

		/** 一行：目录（chevron + 文件夹 + 链名 + 聚合）或文件（chevron 位空 + 类型图标 + 文件名 + 计数）。 */
		function TreeRow({ row, isDir, open, delivered, t, rowRef, tabIndex, onActivate, onFocusRow }) {
			const rawName = isDir && row.node.rootKey === "ws" && row.node.name === "" ? t("tree.workspace") : row.node.name;
			const parts = isDir ? chainParts(rawName) : { anc: "", leaf: row.node.name };
			const title = isDir ? row.node.name : row.node.display;
			const FolderIcon = open ? IconFolderOpen : IconFolderClose;
			return jsxs("div", {
				ref: rowRef,
				className: "dtree-row",
				role: "treeitem",
				"data-row-id": row.node.id,
				"data-kind": isDir ? "dir" : "file",
				"data-depth": row.depth,
				"aria-level": row.depth + 1,
				...(isDir ? { "aria-expanded": open } : { "aria-selected": false }),
				tabIndex,
				title,
				style: { "--dtree-indent": `${12 + row.depth * 14}px` },
				onClick: onActivate,
				onFocus: onFocusRow,
				children: [
					jsx("span", { className: "dtree-chevron", "aria-hidden": "true", children: isDir ? jsx(IconChevronRight, {}) : null }),
					jsx("span", {
						className: "dtree-glyph",
						"aria-hidden": "true",
						children: isDir
							? jsx(FolderIcon, { size: 16 })
							: jsx(FileTypeIcon, { path: row.node.display, size: 16 }),
					}),
					jsxs("span", { className: "dtree-name", children: [
						isDir && parts.anc !== "" ? jsx("span", { className: "dtree-anc", children: parts.anc }) : null,
						jsx("span", { className: "dtree-leaf", children: parts.leaf }),
					] }),
					!isDir && delivered ? jsx("span", { className: "dtree-chip", children: t("tree.delivered") }) : null,
					isDir
						? jsxs("span", { className: "dtree-meta", children: [
							jsx("span", { className: "dtree-files", children: t("tree.files", { count: String(row.node.count) }) }),
							countsOf(row.node, t, true),
						] })
						: jsxs("span", { className: "dtree-meta", children: [
							jsx("span", { className: "dtree-hint", children: t("tree.preview") }),
							countsOf(row.node, t, false),
						] }),
				],
			});
		}

		/** 改动文件卡片：目录树主体。 */
		function ChangedTreeCard({ summary, sessionId, openFile, openReview, deliveredKeys, t }) {
			const [expanded, setExpanded] = useState(false);
			const [manual, setManual] = useState(() => new Map());
			const [activeId, setActiveId] = useState(null);
			const treeRef = useRef(null);
			const focusAfterRender = useRef(null);

			const files = useMemo(
				() => (summary.files || []).map((file, index) => ({ ...file, index })),
				[summary],
			);
			const built = useMemo(() => buildForest(files), [files]);

			const isOpen = useCallback(
				(node) => {
					const manualState = manual.get(node.id);
					if (manualState !== undefined) return manualState;
					if (node.isRoot === true) return true;
					if (expanded) return true;
					return autoOpen(node);
				},
				[manual, expanded],
			);

			const all = useMemo(() => visibleRows(built, isOpen), [built, isOpen]);
			const touched = expanded || manual.size > 0;
			const shown = touched ? all : all.slice(0, BUDGET_ROWS);

			useEffect(() => {
				if (focusAfterRender.current === null) return;
				const id = focusAfterRender.current;
				focusAfterRender.current = null;
				const tree = treeRef.current;
				if (tree === null || tree === undefined) return;
				for (const element of tree.querySelectorAll("[data-row-id]")) {
					if (element.dataset.rowId === id) {
						element.focus();
						break;
					}
				}
			});

			const rows = shown;
			const focusableId = activeId;

			const toggleDir = useCallback(
				(node, keepFocus) => {
					setManual((current) => {
						const next = new Map(current);
						next.set(node.id, !isOpen(node));
						return next;
					});
					setActiveId(node.id);
					if (keepFocus) focusAfterRender.current = node.id;
				},
				[isOpen],
			);

			const activate = useCallback(
				(row) => {
					if (row.node.kind === "dir") {
						toggleDir(row.node, false);
						return;
					}
					openReview(row.node.index);
				},
				[openReview, toggleDir],
			);

			const onKeyDown = useCallback(
				(event) => {
					const elements = [...(treeRef.current === null ? [] : treeRef.current.querySelectorAll("[data-row-id]"))];
					if (elements.length === 0) return;
					const index = elements.findIndex((element) => element.dataset.rowId === activeId);
					const at = index === -1 ? 0 : index;
					const row = rows[at];
					if (row === undefined) return;
					const move = (next) => {
						const target = rows[next];
						if (target === undefined) return;
						event.preventDefault();
						setActiveId(target.node.id);
						focusAfterRender.current = target.node.id;
					};
					switch (event.key) {
						case "ArrowDown":
							move(Math.min(at + 1, rows.length - 1));
							return;
						case "ArrowUp":
							move(Math.max(at - 1, 0));
							return;
						case "Home":
							move(0);
							return;
						case "End":
							move(rows.length - 1);
							return;
						case "ArrowRight": {
							if (row.node.kind !== "dir") return;
							event.preventDefault();
							if (!isOpen(row.node)) toggleDir(row.node, true);
							else move(at + 1);
							return;
						}
						case "ArrowLeft": {
							event.preventDefault();
							if (row.node.kind === "dir" && isOpen(row.node)) {
								toggleDir(row.node, true);
								return;
							}
							for (let cursor = at - 1; cursor >= 0; cursor -= 1) {
								if (rows[cursor].depth === row.depth - 1) {
									move(cursor);
									return;
								}
							}
							return;
						}
						case "Enter":
						case " ":
							event.preventDefault();
							if (row.node.kind === "dir") toggleDir(row.node, true);
							else openReview(row.node.index);
							return;
						default:
							return;
					}
				},
				[activeId, isOpen, openReview, rows, toggleDir],
			);

			if (summary.total === 1 && files.length === 1) {
				const file = files[0];
				return jsx("div", {
					className: "dtree-card",
					"data-single": true,
					children: jsx(CardHeader, { summary, single: file, t, onClick: () => openReview(0) }),
				});
			}

			const foldable = all.length > BUDGET_ROWS || expanded;
			return jsxs("div", {
				className: "dtree-card",
				"data-dtree-changes": true,
				children: [
					jsx(CardHeader, { summary, t, onClick: () => openReview(0) }),
					jsx("div", {
						ref: treeRef,
						className: "dtree-tree",
						role: "tree",
						"aria-label": t("tree.aria"),
						onKeyDown,
						children: rows.map((row, index) => {
							const isDir = row.node.kind === "dir";
							return jsx(
								TreeRow,
								{
									row,
									isDir,
									open: isDir ? isOpen(row.node) : false,
									delivered: !isDir && deliveredKeys.has(keyOf(row.node.display)),
									t,
									tabIndex: focusableId === null ? (index === 0 ? 0 : -1) : focusableId === row.node.id ? 0 : -1,
									onActivate: () => activate(row),
									onFocusRow: () => setActiveId(row.node.id),
								},
								row.node.id,
							);
						}),
					}),
					foldable
						? jsxs("button", {
							type: "button",
							className: "dtree-fold",
							"aria-expanded": expanded,
							"aria-label": t(expanded ? "tree.collapseAria" : "tree.expandAria", { count: String(summary.total) }),
							onClick: () => {
								setExpanded((value) => !value);
								setManual(new Map());
								setActiveId(null);
							},
							children: [
								jsx("span", { children: expanded ? t("tree.collapse") : t("tree.all", { count: String(summary.total) }) }),
								expanded ? jsx(IconChevronUp, {}) : jsx(IconChevronDown, {}),
							],
						})
						: null,
				],
			});
		}

		/** 卡片头部：图标块 + 标题 + 总量；悬停把总量换成「在侧边栏预览」。 */
		function CardHeader({ summary, single, t, onClick }) {
			const label = single === undefined
				? t("changes.title", { count: String(summary.total) })
				: t("changes.singleTitle", { name: single.display.split("/").pop() });
			return jsxs("button", {
				type: "button",
				className: "dtree-head",
				onClick,
				"aria-label": single === undefined ? t("changes.openReview") : t("changes.viewDiff", { name: single.display }),
				children: [
					jsx("span", { className: "dtree-tile", children: single === undefined
						? jsx(FileTypeIcon, { kind: "code", size: 20 })
						: jsx(FileTypeIcon, { path: single.path, size: 20 }) }),
					jsxs("span", { className: "dtree-titles", children: [
						jsx("span", { className: "dtree-title", children: label }),
						jsxs("span", { className: "dtree-stat", children: [
							jsxs("span", { className: "dtree-count", children: [
								jsx("span", { className: "dtree-add", children: `+${GROUPED.format(summary.added || 0)}` }),
								jsx("span", { className: "dtree-del", children: `−${GROUPED.format(summary.deleted || 0)}` }),
							] }),
							jsx("span", { className: "dtree-hint", children: t("tree.preview") }),
						] }),
					] }),
				],
			});
		}

		/** 一张交付卡片：整卡预览 + 原生打开；本轮也改动过时图标角上给一个小圆点。 */
		function PresentedCard({ file, cwd, phase, host, alsoChanged, t, onPreview, onOpen }) {
			const name = normalizePath(file.path).split("/").pop();
			const available = host !== null && host !== "error" && host.available === true;
			const status = phase === undefined
				? file.description
				: t(phase === "opening" ? "presented.opening" : phase === "opened" ? "presented.opened" : phase === "unavailable" ? "presented.nativeUnavailable" : "presented.error");
			return jsxs("div", {
				className: "dtree-file",
				"data-dtree-presented": true,
				children: [
					jsx("button", {
						type: "button",
						className: "dtree-overlay",
						"aria-label": t("presented.previewCard", { name: file.path }),
						title: file.path,
						onClick: onPreview,
					}),
					jsxs("span", { className: "dtree-icon", children: [
						jsx(FileTypeIcon, { path: file.path, size: 20 }),
						alsoChanged ? jsx("span", { className: "dtree-dot", title: t("tree.alsoChanged"), "aria-hidden": "true" }) : null,
					] }),
					jsxs("div", { className: "dtree-body", children: [
						jsxs("div", { className: "dtree-details", children: [
							jsx("span", { className: "dtree-file-name", children: name }),
							jsx("span", {
								className: "dtree-desc",
								"data-error": phase === "error" || phase === "unavailable" ? true : undefined,
								role: phase === undefined ? undefined : "status",
								children: status === undefined || status === "" ? t("presented.file") : status,
							}),
						] }),
						available
							? jsx("div", { className: "dtree-actions", children: jsx("button", {
								type: "button",
								className: "dtree-action",
								title: t("presented.openNative"),
								"aria-label": t("presented.openNative"),
								disabled: phase === "opening",
								onClick: onOpen,
								children: jsx(IconExternal, {}),
							}) })
							: null,
					] }),
				],
			});
		}

		/** 交付文件区：双列 60px 网格（窄容器单列），超过 4 张折叠。 */
		function PresentedSection({ files, cwd, deliveredChanged, t, onPreview, onOpen }) {
			const [expanded, setExpanded] = useState(false);
			const [host, setHost] = useState(hostCache);
			const [phases, setPhases] = useState(() => ({}));

			useEffect(() => {
				const listener = () => setHost(hostCache);
				hostListeners.add(listener);
				if (hostCache === null) void loadHost();
				return () => hostListeners.delete(listener);
			}, []);

			const collapsible = files.length > PRESENTED_COLLAPSE;
			const shown = collapsible && !expanded ? files.slice(0, PRESENTED_COLLAPSE) : files;

			const open = useCallback(
				async (file) => {
					const key = `${file.seq}:${file.index}`;
					setPhases((current) => ({ ...current, [key]: "opening" }));
					const result = await openPresentedFile(file.sessionId, file, "open");
					setPhases((current) => ({ ...current, [key]: result === "ok" ? "opened" : result }));
					if (result === "ok") {
						setTimeout(() => {
							setPhases((current) => {
								const next = { ...current };
								delete next[key];
								return next;
							});
						}, SUCCESS_HOLD_MS);
					}
				},
				[],
			);

			return jsxs("div", {
				className: "dtree-presented-root",
				"data-dtree-presented-root": true,
				children: [
					host === "error"
						? jsx("span", { className: "dtree-host-status", children: t("presented.hostError") })
						: host !== null && host.available !== true
							? jsx("span", { className: "dtree-host-status", children: t("presented.unavailable") })
							: null,
					jsx("div", {
						className: "dtree-grid",
						"data-single": files.length === 1 ? true : undefined,
						children: shown.map((file) => jsx(
							PresentedCard,
							{
								file,
								cwd,
								phase: phases[`${file.seq}:${file.index}`],
								host,
								alsoChanged: deliveredChanged.has(keyOf(file.path)),
								t,
								onPreview: () => onPreview(file.path),
								onOpen: () => void open(file),
							},
							`${file.seq}:${file.index}`,
						)),
					}),
					collapsible
						? jsxs("button", {
							type: "button",
							className: "dtree-presented-fold",
							"aria-expanded": expanded,
							onClick: () => setExpanded((value) => !value),
							children: [
								jsx("span", { children: expanded ? t("presented.collapse") : t("presented.all", { count: files.length }) }),
								expanded ? jsx(IconChevronUp, {}) : jsx(IconChevronDown, {}),
							],
						})
						: null,
				],
			});
		}

		/** 收尾槽位的入口组件：读 turn data，失败就什么都不渲染。 */
		function DeliveryTreeTail(props) {
			const { turn, seq, sessionId, openFile, ctx } = props;
			const t = useMemo(() => (typeof props.t === "function" ? props.t : makeTranslator(ctx)), [ctx, props.t]);

			let data = null;
			try {
				data = turn !== undefined && turn !== null && turn.data !== undefined ? turn.data.get("deliverables") : null;
			} catch (error) {
				data = null;
			}

			const announced = data !== null && data !== undefined && data.changes !== undefined ? data.changes : null;
			const url = announced === null ? null : summaryUrl(sessionId, announced.seq);
			const [summary, setSummary] = useState(() => (url === null ? undefined : summaryCache.get(url)));

			useEffect(() => {
				if (url === null) return undefined;
				const sync = () => setSummary(summaryCache.get(url));
				sync();
				summaryListeners.add(sync);
				if (summaryCache.get(url) === undefined) void loadSummary(url);
				return () => summaryListeners.delete(sync);
			}, [url]);

			const presented = useMemo(() => presentedBefore(data !== null && data !== undefined ? data.presented : null, seq), [data, seq]);

			const changedKeys = useMemo(() => {
				const keys = new Set();
				if (summary !== undefined && summary !== null && Array.isArray(summary.files)) {
					for (const file of summary.files) keys.add(keyOf(file.display || file.path));
				}
				return keys;
			}, [summary]);

			const openReview = useCallback(
				(index) => {
					if (summary === undefined || summary === null) return;
					const sidebar = ctx !== undefined && ctx !== null ? ctx.get?.("sidebarRight") : null;
					const address = `${REVIEW_ADDRESS}${encodeURIComponent(sessionId)}/${announced.seq}/${summary.turn}`;
					if (sidebar !== undefined && sidebar !== null && typeof sidebar.openResource === "function") {
						try {
							sidebar.openResource(address, { params: { index } });
							return;
						} catch (error) {
							/* 落到聊天内预览 */
						}
					}
					const file = summary.files[index];
					if (file !== undefined && typeof openFile === "function") openFile(file.path);
				},
				[announced, ctx, openFile, sessionId, summary],
			);

			const deliveredChanged = useMemo(() => {
				const keys = new Set();
				for (const file of presented) if (changedKeys.has(keyOf(file.path))) keys.add(keyOf(file.path));
				return keys;
			}, [changedKeys, presented]);

			const hasChanges = summary !== undefined && summary !== null && summary !== "loading" && summary !== "missing" && summary !== "error" && Array.isArray(summary.files) && summary.files.length > 0;
			const hasPresented = presented.length > 0;
			if (!hasChanges && !hasPresented) return null;

			return jsxs(React.Fragment, {
				children: [
					hasChanges ? jsx(ChangedTreeCard, {
						summary,
						sessionId,
						openFile,
						openReview,
						deliveredKeys: deliveredChanged,
						t,
					}) : null,
					hasPresented ? jsx(PresentedSection, {
						files: presented.map((file) => ({ ...file, sessionId })),
						deliveredChanged,
						t,
						onPreview: (path) => {
							if (typeof openFile === "function") openFile(path);
						},
					}) : null,
				],
			});
		}

		//#endregion

		//#region 样式与字典

		/** 面板样式。目录行/文件行的尺寸与内置卡片保持一致（32px，触控 44px）。 */
		const CSS = `
[data-changed-files]{display:none!important}
div:has(> [data-presented-files-row]){display:none!important}
.dtree-card{display:flex;flex-direction:column;min-width:0;overflow:hidden;margin-top:4px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.dtree-card[data-single="true"]{border-color:var(--dsw-alias-border-l1)}
.dtree-head{box-sizing:border-box;display:flex;align-items:center;gap:10px;width:100%;height:60px;margin:0;padding:8px 10px;border:0;font:inherit;color:inherit;text-align:left;cursor:pointer;background:var(--dsw-static-neutral-50);transition:background-color .12s}
.dtree-head:hover,.dtree-head:focus-visible{background:var(--dsw-static-neutral-100)}
.dtree-head:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--dsw-alias-state-business-primary)}
body[data-ds-dark-theme] .dtree-head{background:var(--dsw-static-neutral-850)}
body[data-ds-dark-theme] .dtree-head:hover,body[data-ds-dark-theme] .dtree-head:focus-visible{background:var(--dsw-static-neutral-800)}
.dtree-tile{box-sizing:border-box;display:grid;place-items:center;flex:none;width:40px;height:40px;border-radius:10px;border:.5px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-static-neutral-00) 50%,transparent)}
body[data-ds-dark-theme] .dtree-tile{background:color-mix(in srgb,var(--dsw-static-neutral-00) 5%,transparent)}
.dtree-titles{display:flex;flex-direction:column;flex:1;min-width:0}
.dtree-title{font-size:13px;font-weight:500;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtree-stat{display:inline-flex;align-items:center;font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.dtree-count{display:inline-flex;gap:6px;font-family:var(--ds-font-family-code);white-space:nowrap}
.dtree-add{color:var(--dsw-alias-state-success-primary)}
.dtree-del{color:var(--dsw-alias-state-error-primary)}
.dtree-head .dtree-hint{display:none}
.dtree-head:hover .dtree-count,.dtree-head:focus-visible .dtree-count{display:none}
.dtree-head:hover .dtree-stat .dtree-hint,.dtree-head:focus-visible .dtree-stat .dtree-hint{display:inline}
.dtree-tree{border-top:.5px solid var(--dsw-alias-border-l2)}
.dtree-row{box-sizing:border-box;display:flex;align-items:center;gap:6px;height:28px;padding:0 18px 0 var(--dtree-indent,12px);cursor:pointer;user-select:none}
.dtree-row:hover,.dtree-row:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
.dtree-row:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--dsw-alias-state-business-primary)}
.dtree-chevron{display:grid;place-items:center;flex:none;width:12px;height:12px;color:var(--dsw-alias-label-tertiary)}
.dtree-chevron svg{width:12px;height:12px;transition:transform .12s ease}
.dtree-glyph{display:grid;place-items:center;flex:none;width:16px;height:16px;color:var(--dsw-alias-label-tertiary)}
.dtree-glyph svg{display:block}
.dtree-row[data-kind="dir"]:hover .dtree-glyph,.dtree-row[data-kind="dir"]:focus-visible .dtree-glyph{color:var(--dsw-alias-label-secondary)}
.dtree-row[data-kind="dir"][aria-expanded="true"] .dtree-chevron svg{transform:rotate(90deg)}
.dtree-name{display:flex;align-items:baseline;min-width:0;font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden}
.dtree-row[data-kind="dir"] .dtree-name{font-weight:500;color:var(--dsw-alias-label-secondary)}
.dtree-row[data-kind="file"] .dtree-name{color:var(--dsw-alias-label-primary)}
.dtree-anc{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary)}
.dtree-leaf{flex:none}
.dtree-chip{flex:none;margin-left:2px;height:16px;padding:0 5px;border-radius:4px;font-size:10px;line-height:16px;font-weight:500;color:var(--dsw-alias-link);background:color-mix(in srgb,var(--dsw-alias-link) 11%,transparent)}
.dtree-meta{display:inline-flex;align-items:center;gap:10px;flex:none;margin-left:auto;font-family:var(--ds-font-family-code);font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dtree-files{font-family:var(--dsw-font-family)}
.dtree-row .dtree-hint{display:none;font-family:var(--dsw-font-family);font-size:11px}
.dtree-row[data-kind="file"]:hover .dtree-count,.dtree-row[data-kind="file"]:focus-visible .dtree-count{display:none}
.dtree-row[data-kind="file"]:hover .dtree-hint,.dtree-row[data-kind="file"]:focus-visible .dtree-hint{display:inline}
.dtree-fold{display:inline-flex;align-items:center;justify-content:flex-start;gap:4px;width:100%;margin:0;padding:10px 18px 10px 14px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer}
.dtree-fold:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dtree-fold svg{flex:none;width:14px;height:14px}
.dtree-presented-root{display:flex;flex-direction:column;gap:8px;margin-top:8px;container-type:inline-size}
.dtree-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;min-width:0}
.dtree-grid[data-single="true"]{grid-template-columns:minmax(0,1fr)}
@container (width<=620px){.dtree-grid{grid-template-columns:minmax(0,1fr)}}
.dtree-file{position:relative;box-sizing:border-box;display:flex;align-items:center;gap:10px;height:60px;min-width:0;padding:8px 10px;overflow:hidden;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-static-neutral-50);transition:background-color .12s}
.dtree-file:hover{background:var(--dsw-static-neutral-100)}
body[data-ds-dark-theme] .dtree-file{background:var(--dsw-static-neutral-850)}
body[data-ds-dark-theme] .dtree-file:hover{background:var(--dsw-static-neutral-800)}
.dtree-overlay{position:absolute;inset:0;z-index:1;width:100%;padding:0;border:0;border-radius:inherit;background:transparent;cursor:pointer}
.dtree-overlay:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--dsw-alias-state-business-primary)}
.dtree-icon{position:relative;z-index:2;box-sizing:border-box;display:grid;place-items:center;flex:none;width:40px;height:40px;border-radius:10px;border:.5px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-static-neutral-00) 50%,transparent);overflow:hidden}
body[data-ds-dark-theme] .dtree-icon{background:color-mix(in srgb,var(--dsw-static-neutral-00) 5%,transparent)}
.dtree-dot{position:absolute;top:5px;right:5px;width:7px;height:7px;border-radius:99px;background:var(--dsw-alias-link);box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1)}
.dtree-body{position:relative;z-index:2;display:flex;align-items:center;justify-content:space-between;gap:12px;flex:1;min-width:0;pointer-events:none}
.dtree-details{display:flex;flex-direction:column;justify-content:center;gap:2px;flex:1;min-width:0}
.dtree-file-name{font-size:13px;font-weight:500;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtree-desc{font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtree-desc[data-error="true"]{color:var(--dsw-alias-state-error-primary)}
.dtree-actions{display:inline-flex;flex:none;pointer-events:auto}
.dtree-action{display:grid;place-items:center;width:26px;height:26px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dtree-action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dtree-action:disabled{cursor:progress}
.dtree-action svg{width:14px;height:14px}
.dtree-host-status{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dtree-presented-fold{display:inline-flex;align-items:center;align-self:center;gap:4px;padding:1px 11px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dtree-presented-fold:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dtree-presented-fold svg{flex:none;width:14px;height:14px}
@media (pointer:coarse){.dtree-row{height:44px}}
`;

		/** 中文文案（与内置插件同词表，新增的 tree.* 为本插件专属）。 */
		const DICT = {
			zh: {
				"changes.title": "已编辑 {count} 个文件",
				"changes.singleTitle": "已编辑 {name}",
				"changes.binary": "二进制",
				"changes.oversized": "过大",
				"changes.openReview": "在侧边栏查看本轮改动",
				"changes.viewDiff": "查看 {name} 的改动",
				"tree.aria": "本轮改动的文件",
				"tree.workspace": "工作区",
				"tree.files": "{count} 个文件",
				"tree.delivered": "交付",
				"tree.alsoChanged": "本轮也改动过",
				"tree.preview": "在侧边栏预览",
				"tree.all": "全部 {count} 个文件",
				"tree.expandAria": "展开全部 {count} 个改动文件",
				"tree.collapse": "收起",
				"tree.collapseAria": "收起改动文件列表",
				"presented.preview": "在侧边栏预览",
				"presented.previewCard": "在侧边栏预览 {name}",
				"presented.file": "文件",
				"presented.opening": "正在打开…",
				"presented.opened": "已请求打开",
				"presented.error": "打开失败，点击重试",
				"presented.nativeUnavailable": "此 Host 没有可用的桌面应用",
				"presented.unavailable": "此 Host 没有桌面，无法用外部应用打开；文件仍可在侧边栏预览。",
				"presented.hostError": "无法读取 Host 桌面信息",
				"presented.openNative": "用默认应用打开",
				"presented.all": "全部 {count} 个文件",
				"presented.collapse": "收起",
			},
			en: {
				"changes.title": "Edited {count} files",
				"changes.singleTitle": "Edited {name}",
				"changes.binary": "binary",
				"changes.oversized": "too large",
				"changes.openReview": "Review this turn’s changes in the sidebar",
				"changes.viewDiff": "View changes to {name}",
				"tree.aria": "Files changed this turn",
				"tree.workspace": "Workspace",
				"tree.files": "{count} files",
				"tree.delivered": "Delivered",
				"tree.alsoChanged": "Also changed this turn",
				"tree.preview": "Preview in sidebar",
				"tree.all": "All {count} files",
				"tree.expandAria": "Show all {count} changed files",
				"tree.collapse": "Collapse",
				"tree.collapseAria": "Collapse changed files",
				"presented.preview": "Preview in sidebar",
				"presented.previewCard": "Preview {name} in sidebar",
				"presented.file": "File",
				"presented.opening": "Opening…",
				"presented.opened": "Open requested",
				"presented.error": "Could not open. Click to retry.",
				"presented.nativeUnavailable": "This Host has no desktop app available",
				"presented.unavailable": "This Host has no desktop. Files can still be previewed in the sidebar.",
				"presented.hostError": "Could not read the Host desktop information",
				"presented.openNative": "Open with default app",
				"presented.all": "All {count} files",
				"presented.collapse": "Collapse",
			},
		};

		//#endregion

		//#region 挂载

		let styleInstalled = false;

		/** 注入一次面板样式（含隐藏内置卡片的规则）。 */
		function installStyle() {
			if (styleInstalled) return;
			if (typeof document === "undefined") return;
			const id = "dsh-delivery-tree/client.css";
			if (document.querySelector(`style[data-plugin-css="${id}"]`) === null) {
				const tag = document.createElement("style");
				tag.dataset.plugin = "dsh-delivery-tree";
				tag.dataset.pluginCss = id;
				tag.textContent = CSS;
				document.head.appendChild(tag);
			}
			styleInstalled = true;
		}

		/** Client 半入口：字典 + 收尾槽位。任何一步失败都只降级，不影响 GUI。 */
		function apply(ctx) {
			try {
				if (ctx === undefined || ctx === null) return;
				installStyle();
				if (typeof ctx.effect === "function" && ctx.locale !== undefined) {
					ctx.effect(() => {
						try {
							const dispose = ctx.locale.register(NS, DICT);
							return typeof dispose === "function" ? dispose : () => {};
						} catch (error) {
							console.warn("[dsh-delivery-tree] locale.register 失败", error);
							return () => {};
						}
					}, "dsh-delivery-tree: dictionaries");
				}
				try {
					if (typeof ctx.on === "function") ctx.on("connection/reset", resetCaches);
				} catch (error) {
					/* 连接钩子缺失时缓存只在页面生命周期内存活 */
				}
				const slots = ctx.slots;
				if (slots === undefined || typeof slots.inject !== "function" || typeof slots.register !== "function") {
					console.warn("[dsh-delivery-tree] 缺少 slots 服务，本插件不注册收尾面板");
					return;
				}
				slots.inject(TAIL_SLOT, () =>
					slots.register(
						{
							name: TAIL_SLOT,
							id: ENTRY_ID,
							order: -1,
							locale: NS,
							registrant: "dsh-delivery-tree",
						},
						(props) => jsx(DeliveryTreeTail, { ...props, ctx }),
					),
				);
			} catch (error) {
				console.warn("[dsh-delivery-tree] Client 半挂载失败（GUI 保持可用）", error);
			}
		}

		/** 测试用：重置模块级缓存。 */
		function __resetCaches() {
			resetCaches();
			styleInstalled = false;
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.DICT = DICT;
		exports.CSS = CSS;
		exports.buildForest = buildForest;
		exports.visibleRows = visibleRows;
		exports.splitDisplay = splitDisplay;
		exports.normalizePath = normalizePath;
		exports.presentedBefore = presentedBefore;
		exports.autoOpen = autoOpen;
		exports.DeliveryTreeTail = DeliveryTreeTail;
		exports.ChangedTreeCard = ChangedTreeCard;
		exports.BUDGET_ROWS = BUDGET_ROWS;
		exports.AUTO_OPEN_MAX = AUTO_OPEN_MAX;
		exports.__resetCaches = __resetCaches;
		return module.exports;
	},
});












