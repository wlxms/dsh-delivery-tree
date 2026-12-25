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

		/** 收尾槽位（只读轮次历史）与会话审阅槽位（输入框上方可交互树）。 */
		const TAIL_SLOT = "conversation.chat.turnTail";
		const SESSION_DOCK_SLOT = "conversation.input.dock";
		const ENTRY_ID = "dsh-delivery-tree";
		const SESSION_ENTRY_ID = "dsh-delivery-tree-session";

		/** 凭据化路由（文档相对形式，与内置插件一致）。 */
		const SUMMARY_ROUTE = "api/changes.summary";
		const PRESENT_OPEN_ROUTE = "api/present.open";
		const PRESENT_HOST_ROUTE = "api/present.host";
		const TURN_CHANGES_DIFF_ROUTE = "/dsh-turn-changes/diff";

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
				synthetic: entry.synthetic === true,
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
			node.synthetic = node.children.length > 0;
			for (const child of node.children) {
				aggregate(child);
				node.added += child.added;
				node.deleted += child.deleted;
				node.count += child.count;
				node.binary = node.binary || child.binary;
				node.synthetic = node.synthetic && child.synthetic === true;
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
			diffCountCache.clear();
			diffCountPending = new Set();
			hostCache = null;
			hostPending = null;
			for (const listener of summaryListeners) listener();
			for (const listener of diffCountListeners) listener();
		}

		const diffCountCache = new Map();
		const diffCountListeners = new Set();
		let diffCountPending = new Set();

		function splitDiffLines(text) {
			if (typeof text !== "string" || text.length === 0) return [];
			const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
			const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
			return trimmed.split("\n");
		}

		function countLineDiffText(beforeText, afterText) {
			const before = typeof beforeText === "string" ? beforeText : "";
			const after = typeof afterText === "string" ? afterText : "";
			if (before === after) return { added: 0, deleted: 0 };
			const a = splitDiffLines(before);
			const b = splitDiffLines(after);
			if (a.length === 0) return { added: b.length, deleted: 0 };
			if (b.length === 0) return { added: 0, deleted: a.length };

			let start = 0;
			while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
			let aEnd = a.length;
			let bEnd = b.length;
			while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
				aEnd -= 1;
				bEnd -= 1;
			}
			const aLen = aEnd - start;
			const bLen = bEnd - start;
			if (aLen === 0 || bLen === 0) return { added: bLen, deleted: aLen };

			if (aLen * bLen <= 250000) {
				const prev = new Array(bLen + 1).fill(0);
				const curr = new Array(bLen + 1).fill(0);
				for (let i = 0; i < aLen; i += 1) {
					const lineA = a[start + i];
					for (let j = 0; j < bLen; j += 1) {
						curr[j + 1] = lineA === b[start + j]
							? prev[j] + 1
							: (prev[j + 1] >= curr[j] ? prev[j + 1] : curr[j]);
					}
					for (let j = 0; j <= bLen; j += 1) {
						prev[j] = curr[j];
						curr[j] = 0;
					}
				}
				const common = prev[bLen];
				return { added: bLen - common, deleted: aLen - common };
			}

			const freq = new Map();
			for (let i = 0; i < aLen; i += 1) {
				const line = a[start + i];
				freq.set(line, (freq.get(line) || 0) + 1);
			}
			let matched = 0;
			for (let j = 0; j < bLen; j += 1) {
				const line = b[start + j];
				const count = freq.get(line) || 0;
				if (count > 0) {
					freq.set(line, count - 1);
					matched += 1;
				}
			}
			return { added: bLen - matched, deleted: aLen - matched };
		}

		function diffCacheKey(entry) {
			return `${entry.sessionId || ""}\0${entry.path}\0${entry.updatedAt || entry.turn || 0}`;
		}

		async function loadDiffCount(key, relPath, sessionId) {
			if (diffCountCache.has(key) || diffCountPending.has(key)) return;
			diffCountPending.add(key);
			const params = new URLSearchParams({ path: relPath });
			if (sessionId) params.set("sessionId", sessionId);
			let next = "error";
			try {
				const response = await fetch(`${TURN_CHANGES_DIFF_ROUTE}?${params.toString()}`);
				if (response.ok) {
					const payload = await response.json();
					if (payload && typeof payload === "object") {
						next = countLineDiffText(payload.before, payload.after);
					}
				}
			} catch (error) {
				next = "error";
			}
			diffCountPending.delete(key);
			diffCountCache.set(key, next);
			for (const listener of diffCountListeners) listener();
		}

		function renderActionIcon(action, t) {
			const kind = action === "created" ? "created" : (action === "deleted" ? "deleted" : "modified");
			const label = t(kind === "created" ? "review.created" : (kind === "deleted" ? "review.deleted" : "review.modified"));
			const glyph = kind === "created"
				? jsx("path", { d: "M7 4v6M4 7h6", stroke: "currentColor", strokeWidth: 1.35, strokeLinecap: "round" })
				: kind === "deleted"
					? jsx("path", { d: "M4 7h6", stroke: "currentColor", strokeWidth: 1.35, strokeLinecap: "round" })
					: jsx("path", { d: "M4.1 7.2c.65-1.25 1.9-1.25 2.9 0s2.25 1.25 2.9 0", fill: "none", stroke: "currentColor", strokeWidth: 1.35, strokeLinecap: "round" });
			return jsxs("svg", {
				className: "dtree-status-icon",
				"data-action": kind,
				width: 14,
				height: 14,
				viewBox: "0 0 14 14",
				role: "img",
				"aria-label": label,
				children: [
					jsx("title", { children: label }),
					jsx("rect", {
						x: 1,
						y: 1,
						width: 12,
						height: 12,
						rx: 3,
						fill: "none",
						stroke: "currentColor",
						strokeWidth: 1.25,
					}),
					glyph,
				],
			});
		}

		function renderFileBarIcon() {
			return jsxs("svg", {
				width: 13,
				height: 13,
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.4,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
				children: [
					jsx("path", { d: "M9.5 1.75H4.25A1.25 1.25 0 0 0 3 3v10a1.25 1.25 0 0 0 1.25 1.25h7.5A1.25 1.25 0 0 0 13 13V5.25Z" }),
					jsx("path", { d: "M9.5 1.75V5.25H13" }),
					jsx("path", { d: "M5.75 8.5h4.5M5.75 11h3" }),
				],
			});
		}

		function renderKeepIcon() {
			return jsx("svg", {
				width: 13,
				height: 13,
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.7,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
				children: jsx("path", { d: "M3 8.4l3.1 3.1 6.9-7" }),
			});
		}

		function renderUndoIcon() {
			return jsxs("svg", {
				width: 13,
				height: 13,
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.5,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
				children: [
					jsx("path", { d: "M5.5 6.8L2.8 4.2l2.7-2.6" }),
					jsx("path", { d: "M3 4.2h5.5a4 4 0 1 1 0 8H6" }),
				],
			});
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

		function collectPendingFiles(node, resolutionMap) {
			if (!node || !resolutionMap) return [];
			if (node.kind === "file") {
				const rec = resolutionMap.get(keyOf(node.display || node.name));
				return rec && rec.resolution === "pending" ? [rec] : [];
			}
			const out = [];
			for (const child of node.children || []) {
				out.push(...collectPendingFiles(child, resolutionMap));
			}
			return out;
		}

		function normalizeRootPrefix(rawPath) {
			return normalizePath(rawPath).replace(/\/+$/, "").toLowerCase();
		}

		function sessionPendingEntries(snapshot, sessionId) {
			if (!snapshot || !Array.isArray(snapshot.entries)) return [];
			const scopedRoot = hostGlobal().__DSH_TURN_CHANGES_WORKSPACE_ROOT__;
			const workspaceRoot = typeof scopedRoot === "string"
				? normalizeRootPrefix(scopedRoot)
				: "";
			const hasSession = typeof sessionId === "string" && sessionId !== "";
			return snapshot.entries
				.filter((entry) => {
					if (!entry || typeof entry.path !== "string" || entry.resolution !== "pending") return false;
					if (hasSession) return entry.sessionId === sessionId;
					if (workspaceRoot !== "" && typeof entry.absolutePath === "string") {
						const abs = normalizePath(entry.absolutePath).toLowerCase();
						return abs === workspaceRoot || abs.startsWith(`${workspaceRoot}/`);
					}
					return true;
				})
				.slice()
				.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		}

		function hostGlobal() {
			return typeof globalThis !== "undefined" ? globalThis : window;
		}

		const TURN_CHANGES_ROUTES = {
			list: "/dsh-turn-changes/list",
			accept: "/dsh-turn-changes/accept",
			reject: "/dsh-turn-changes/reject",
			acceptAll: "/dsh-turn-changes/accept-all",
			rejectAll: "/dsh-turn-changes/reject-all",
			acceptTurn: "/dsh-turn-changes/accept-turn",
			revertTurn: "/dsh-turn-changes/revert-turn",
			acceptTurnFile: "/dsh-turn-changes/accept-turn-file",
			revertTurnFile: "/dsh-turn-changes/revert-turn-file",
			checkpointPreview: "/dsh-turn-changes/checkpoint-preview",
			rollbackToTurn: "/dsh-turn-changes/rollback-to-turn",
			undoRollback: "/dsh-turn-changes/undo-rollback",
		};

		async function fetchTurnChangesJson(url, init) {
			const res = await fetch(url, {
				...init,
				headers: {
					"content-type": "application/json",
					...(init?.headers ?? {}),
				},
			});
			if (!res.ok) throw new Error(`turn-changes request failed: HTTP ${res.status}`);
			return await res.json();
		}

		/** 创建渲染层内置的 turnChangesUi 服务：默认打开 DSH 右侧栏 diff，允许宿主注入自定义 diff 回调（如 VS Code）。 */
		function createTurnChangesUiService(ctx) {
			let customOpener = null;
			let state = { entries: [], turns: [] };
			const listeners = new Set();

			const emit = (next) => {
				state = next;
				for (const listener of [...listeners]) listener(state);
				return state;
			};

			const applyMutation = (task) => task.then((next) => emit(next));

			const defaultOpenDiff = (req) => {
				const sidebar = ctx !== undefined && ctx !== null ? ctx.get?.("sidebarRight") : null;
				if (!sidebar || typeof sidebar.openResource !== "function") return false;
				if (req && req.sessionId && typeof req.turn === "number" && typeof req.seq === "number") {
					const address = `${REVIEW_ADDRESS}${encodeURIComponent(req.sessionId)}/${req.seq}/${req.turn}`;
					try {
						sidebar.openResource(address, req.index !== undefined ? { params: { index: req.index } } : undefined);
						return true;
					} catch (error) {
						/* 回退到单文件预览 */
					}
				}
				if (req && req.sessionId && req.path) {
					const normalized = normalizePath(req.path).split("/").map(encodeURIComponent).join("/");
					try {
						sidebar.openResource(`dsh-resource://file/session/${encodeURIComponent(req.sessionId)}/${normalized}`);
						return true;
					} catch (error) {
						return false;
					}
				}
				return false;
			};

			return {
				snapshot: () => state,
				subscribe(listener) {
					listeners.add(listener);
					listener(state);
					return () => { listeners.delete(listener); };
				},
				refresh: () => applyMutation(fetchTurnChangesJson(TURN_CHANGES_ROUTES.list, { method: "GET" })),
				accept: (path, sessionId) => applyMutation(fetchTurnChangesJson(TURN_CHANGES_ROUTES.accept, {
					method: "POST",
					body: JSON.stringify(sessionId ? { path, sessionId } : { path }),
				})),
				reject: (path, sessionId) => applyMutation(fetchTurnChangesJson(TURN_CHANGES_ROUTES.reject, {
					method: "POST",
					body: JSON.stringify(sessionId ? { path, sessionId } : { path }),
				})),
				acceptAll: (sessionId) => applyMutation(fetchTurnChangesJson(TURN_CHANGES_ROUTES.acceptAll, {
					method: "POST",
					body: JSON.stringify(sessionId ? { sessionId } : {}),
				})),
				rejectAll: (sessionId) => applyMutation(fetchTurnChangesJson(TURN_CHANGES_ROUTES.rejectAll, {
					method: "POST",
					body: JSON.stringify(sessionId ? { sessionId } : {}),
				})),
				acceptTurn: (sessionId, turn) => applyMutation(fetchTurnChangesJson(TURN_CHANGES_ROUTES.acceptTurn, {
					method: "POST",
					body: JSON.stringify({ sessionId, turn }),
				})),
				revertTurn: (sessionId, turn) => applyMutation(fetchTurnChangesJson(TURN_CHANGES_ROUTES.revertTurn, {
					method: "POST",
					body: JSON.stringify({ sessionId, turn }),
				})),
				acceptFileInTurn: (sessionId, turn, path) => applyMutation(fetchTurnChangesJson(TURN_CHANGES_ROUTES.acceptTurnFile, {
					method: "POST",
					body: JSON.stringify({ sessionId, turn, path }),
				})),
				revertFileInTurn: (sessionId, turn, path) => applyMutation(fetchTurnChangesJson(TURN_CHANGES_ROUTES.revertTurnFile, {
					method: "POST",
					body: JSON.stringify({ sessionId, turn, path }),
				})),
				checkpointPreview: (sessionId, targetTurn) => fetchTurnChangesJson(TURN_CHANGES_ROUTES.checkpointPreview, {
					method: "POST",
					body: JSON.stringify({ sessionId, targetTurn }),
				}),
				rollbackToTurn: async (req) => {
					const result = await fetchTurnChangesJson(TURN_CHANGES_ROUTES.rollbackToTurn, {
						method: "POST",
						body: JSON.stringify(req),
					});
					emit({
						entries: result.entries,
						turns: result.turns,
						...(result.rollbacks ? { rollbacks: result.rollbacks } : {}),
					});
					return result;
				},
				undoRollback: async (req) => {
					const result = await fetchTurnChangesJson(TURN_CHANGES_ROUTES.undoRollback, {
						method: "POST",
						body: JSON.stringify(req),
					});
					emit({
						entries: result.entries,
						turns: result.turns,
						...(result.rollbacks ? { rollbacks: result.rollbacks } : {}),
					});
					return result;
				},
				openDiff(req) {
					const opener = customOpener ?? hostGlobal().__DSH_TURN_CHANGES_OPENER__;
					if (opener && typeof opener.openDiff === "function") {
						opener.openDiff(req);
						return true;
					}
					return defaultOpenDiff(req);
				},
				setDiffOpener(opener) {
					customOpener = opener;
				},
				dispose() {
					listeners.clear();
				},
			};
		}

		function getTurnChangesUi(ctx) {
			try {
				const fromCtx = ctx !== undefined && ctx !== null ? ctx.get?.("turnChangesUi") : undefined;
				if (fromCtx && typeof fromCtx.subscribe === "function") return fromCtx;
			} catch (error) {
				/* 可选服务缺失时回退到全局钩子 */
			}
			const fromGlobal = hostGlobal().__DSH_TURN_CHANGES_UI__;
			if (fromGlobal && typeof fromGlobal.subscribe === "function") return fromGlobal;
			return null;
		}

		function findTurnRecord(snapshot, sessionId, turnNumber) {
			if (!snapshot || !Array.isArray(snapshot.turns)) return null;
			const exact = snapshot.turns.find((item) => item && item.sessionId === sessionId && item.turn === turnNumber);
			if (exact) return exact;
			return null;
		}

		function buildResolutionMap(snapshot, sessionId, turnNumber) {
			const map = new Map();
			if (!snapshot) return map;
			if (Array.isArray(snapshot.entries)) {
				for (const entry of snapshot.entries) {
					if (!entry || typeof entry.path !== "string") continue;
					if (sessionId && entry.sessionId && entry.sessionId !== sessionId) continue;
					map.set(keyOf(entry.path), {
						resolution: entry.resolution || "pending",
						action: entry.action || "modified",
						sessionId: entry.sessionId,
						turn: entry.turn,
						path: entry.path,
					});
				}
			}
			const record = turnNumber !== undefined ? findTurnRecord(snapshot, sessionId, turnNumber) : null;
			if (record && Array.isArray(record.changes)) {
				for (const change of record.changes) {
					if (!change || typeof change.path !== "string") continue;
					map.set(keyOf(change.path), {
						resolution: change.resolution || "pending",
						action: change.action || "modified",
						sessionId: record.sessionId,
						turn: record.turn,
						path: change.path,
					});
				}
			}
			return map;
		}

		function mergeSummaryWithTurnChanges(summary, turnRecord) {
			const hasSummary = summary !== undefined && summary !== null && summary !== "loading" && summary !== "missing" && summary !== "error" && Array.isArray(summary.files);
			if (!hasSummary) {
				if (!turnRecord || !Array.isArray(turnRecord.changes) || turnRecord.changes.length === 0) return null;
				let totalAdded = 0;
				let totalDeleted = 0;
				const mapped = turnRecord.changes.map((item) => {
					const hasCounts = typeof item.added === "number" && typeof item.deleted === "number";
					if (hasCounts) {
						totalAdded += item.added;
						totalDeleted += item.deleted;
					}
					return {
						path: item.path,
						display: item.path,
						added: hasCounts ? item.added : 0,
						deleted: hasCounts ? item.deleted : 0,
						binary: item.binary === true,
						oversized: false,
						synthetic: !hasCounts,
					};
				});
				return {
					turn: turnRecord.turn,
					total: mapped.length,
					added: totalAdded,
					deleted: totalDeleted,
					files: mapped,
					synthetic: mapped.every((file) => file.synthetic === true),
				};
			}
			if (!turnRecord || !Array.isArray(turnRecord.changes) || turnRecord.changes.length === 0) return summary;
			const seen = new Set(summary.files.map((item) => keyOf(item.display || item.path)));
			const extras = [];
			let extraAdded = 0;
			let extraDeleted = 0;
			for (const change of turnRecord.changes) {
				if (!change || typeof change.path !== "string") continue;
				if (seen.has(keyOf(change.path))) continue;
				seen.add(keyOf(change.path));
				const hasCounts = typeof change.added === "number" && typeof change.deleted === "number";
				if (hasCounts) {
					extraAdded += change.added;
					extraDeleted += change.deleted;
				}
				extras.push({
					path: change.path,
					display: change.path,
					added: hasCounts ? change.added : 0,
					deleted: hasCounts ? change.deleted : 0,
					binary: change.binary === true,
					oversized: false,
					synthetic: !hasCounts,
				});
			}
			if (extras.length === 0) return summary;
			const mergedFiles = [...summary.files, ...extras];
			return {
				...summary,
				total: mergedFiles.length,
				added: (summary.added || 0) + extraAdded,
				deleted: (summary.deleted || 0) + extraDeleted,
				files: mergedFiles,
			};
		}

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

		/** 改动量：`+a −d`，二进制 / 过大只给状态词，纯 turnChanges 合成行省略 `+0 −0`。 */
		function countsOf(node, t, asDir) {
			if (asDir !== true && node.binary === true) return jsx("span", { className: "dtree-count", children: t("changes.binary") });
			if (asDir !== true && node.oversized === true) return jsx("span", { className: "dtree-count", children: t("changes.oversized") });
			if (node.synthetic === true && (node.added || 0) === 0 && (node.deleted || 0) === 0) return null;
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

		const VIEW_MODE_KEY = "dsh-delivery-tree:view-mode";

		function readSavedViewMode() {
			try {
				const raw = typeof localStorage !== "undefined" ? localStorage.getItem(VIEW_MODE_KEY) : null;
				return raw === "flat" || raw === "tree" ? raw : null;
			} catch {
				return null;
			}
		}

		function saveViewMode(mode) {
			try {
				if (typeof localStorage !== "undefined") localStorage.setItem(VIEW_MODE_KEY, mode);
			} catch {
				/* 忽略存储受限环境 */
			}
		}

		/** 自适应视图模式：窄侧边栏（≤ 360px）默认扁平，宽屏默认目录，手动切换后持久化。 */
		function useViewMode(containerRef) {
			const [saved, setSaved] = useState(() => readSavedViewMode());
			const [narrow, setNarrow] = useState(() => (typeof window !== "undefined" ? window.innerWidth <= 420 : false));
			useEffect(() => {
				const el = containerRef.current;
				if (!el || typeof ResizeObserver !== "function") return undefined;
				const ro = new ResizeObserver((entries) => {
					const width = entries[0]?.contentRect?.width;
					if (typeof width === "number" && width > 0) setNarrow(width <= 360);
				});
				ro.observe(el);
				return () => ro.disconnect();
			}, [containerRef]);
			const setMode = useCallback((next) => {
				setSaved(next);
				saveViewMode(next);
			}, []);
			return { mode: saved ?? (narrow ? "flat" : "tree"), setMode, narrow };
		}

		function splitDirAndFile(displayPath) {
			const norm = normalizePath(displayPath);
			const at = norm.lastIndexOf("/");
			if (at === -1) return { dir: "", name: norm };
			return { dir: norm.slice(0, at), name: norm.slice(at + 1) };
		}

		function renderDiffBar(added, deleted) {
			const total = (added || 0) + (deleted || 0);
			if (total <= 0) return null;
			const greenPct = Math.round(((added || 0) / total) * 100);
			const redPct = 100 - greenPct;
			return jsxs("span", { className: "dtree-diff-bar", "aria-hidden": "true", children: [
				greenPct > 0 ? jsx("span", { className: "dtree-bar-g", style: { width: `${greenPct}%` } }) : null,
				redPct > 0 ? jsx("span", { className: "dtree-bar-r", style: { width: `${redPct}%` } }) : null,
			] });
		}

		function renderIndentGuides(depth, baseOffset) {
			if (depth <= 0) return null;
			const out = [];
			for (let level = 0; level < depth; level += 1) {
				out.push(jsx("span", {
					className: "dtree-guide",
					"aria-hidden": "true",
					style: { left: `${baseOffset + level * 14}px` },
				}, `g${level}`));
			}
			return out;
		}

		function renderModeToggle(mode, setMode) {
			return jsxs("span", {
				className: "dtree-mode-seg",
				role: "group",
				"aria-label": "视图切换",
				onClick: (event) => event.stopPropagation(),
				children: [
					jsx("button", {
						type: "button",
						className: mode === "flat" ? "is-on" : undefined,
						"aria-pressed": mode === "flat",
						onClick: (event) => {
							event.stopPropagation();
							setMode("flat");
						},
						children: "扁平",
					}),
					jsx("button", {
						type: "button",
						className: mode === "tree" ? "is-on" : undefined,
						"aria-pressed": mode === "tree",
						onClick: (event) => {
							event.stopPropagation();
							setMode("tree");
						},
						children: "目录",
					}),
				],
			});
		}

		/** 一行（只读轮次历史）：支持目录树与扁平双模式，行首 2px 状态竖条 + 比例条 + 常驻等宽数字。 */
		function TreeRow({ row, isDir, open, flatMode, delivered, t, rowRef, tabIndex, onActivate, onFocusRow }) {
			const rawName = isDir && row.node.rootKey === "ws" && row.node.name === "" ? t("tree.workspace") : row.node.name;
			const parts = isDir ? chainParts(rawName) : splitDirAndFile(row.node.display || row.node.name);
			const title = isDir ? row.node.name : row.node.display;
			const FolderIcon = open ? IconFolderOpen : IconFolderClose;
			const depth = flatMode ? 0 : row.depth;
			return jsxs("div", {
				ref: rowRef,
				className: isDir ? "dtree-row dtree-dir-row" : "dtree-row dtree-file-row",
				role: "treeitem",
				"data-row-id": row.node.id,
				"data-kind": isDir ? "dir" : "file",
				"data-depth": depth,
				"aria-level": depth + 1,
				...(isDir ? { "aria-expanded": open } : { "aria-selected": false }),
				tabIndex,
				title,
				style: { "--dtree-indent": `${10 + depth * 14}px` },
				onClick: onActivate,
				onFocus: onFocusRow,
				children: [
					!flatMode ? renderIndentGuides(depth, 16) : null,
					isDir ? jsx("span", { className: "dtree-chevron", "aria-hidden": "true", children: jsx(IconChevronRight, {}) }) : null,
					jsx("span", {
						className: "dtree-glyph",
						"aria-hidden": "true",
						children: isDir
							? jsx(FolderIcon, { size: 14 })
							: jsx(FileTypeIcon, { path: row.node.display, size: 14 }),
					}),
					isDir
						? jsxs("span", { className: "dtree-name", children: [
							parts.anc !== "" ? jsx("span", { className: "dtree-anc", children: parts.anc }) : null,
							jsx("span", { className: "dtree-leaf", children: parts.leaf }),
						] })
						: jsxs("span", { className: "dtree-name", children: [
							jsx("span", { className: "dtree-leaf dtree-fname", children: parts.name }),
							flatMode ? jsx("span", { className: "dtree-fdir", children: parts.dir || "根目录" }) : null,
						] }),
					!isDir && delivered ? jsx("span", { className: "dtree-chip", children: t("tree.delivered") }) : null,
					jsxs("span", { className: "dtree-meta", children: [
						isDir ? jsx("span", { className: "dtree-files", children: t("tree.files", { count: String(row.node.count) }) }) : null,
						row.node.binary !== true && row.node.synthetic !== true ? renderDiffBar(row.node.added, row.node.deleted) : null,
						countsOf(row.node, t, isDir),
					] }),
				],
			});
		}

		/** 回填提示词到 DSH Lexical 聊天输入框（仅操作输入框选区，避免触发整页全选）。 */
		function refillComposerPrompt(text) {
			if (typeof document === "undefined" || typeof text !== "string" || text.length === 0) return false;
			const active = document.querySelector('[data-composer-input="true"], [data-lexical-editor="true"], [contenteditable="true"], textarea');
			if (!active) return false;
			if (typeof HTMLTextAreaElement !== "undefined" && active instanceof HTMLTextAreaElement) {
				active.focus();
				const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
				if (setter) setter.call(active, text);
				else active.value = text;
				active.dispatchEvent(new Event("input", { bubbles: true }));
				return true;
			}
			if (typeof active.focus === "function") active.focus();
			if (document.activeElement !== active) return false;
			try {
				if (typeof window !== "undefined" && typeof window.getSelection === "function" && typeof document.createRange === "function") {
					const sel = window.getSelection();
					if (sel) {
						const range = document.createRange();
						range.selectNodeContents(active);
						sel.removeAllRanges();
						sel.addRange(range);
						document.dispatchEvent(new Event("selectionchange"));
					}
				}
				if (document.activeElement === active && (active.textContent || "").length > 0 && typeof document.execCommand === "function") {
					document.execCommand("delete", false, undefined);
				}
				if (typeof DataTransfer === "function" && typeof ClipboardEvent === "function") {
					const dt = new DataTransfer();
					dt.setData("text/plain", text);
					const pasteEvent = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
					active.dispatchEvent(pasteEvent);
					if (pasteEvent.defaultPrevented) return true;
				}
				if (typeof document.execCommand === "function") {
					return document.execCommand("insertText", false, text);
				}
			} catch (error) {
				/* 降级：不破坏页面选区 */
			}
			return false;
		}

		/** 读取 DSH 聊天输入框当前文本。 */
		function readComposerPromptText() {
			if (typeof document === "undefined") return "";
			const active = document.querySelector('[data-composer-input="true"], [data-lexical-editor="true"], [contenteditable="true"], textarea');
			if (!active) return "";
			if (typeof HTMLTextAreaElement !== "undefined" && active instanceof HTMLTextAreaElement) {
				return (active.value || "").trim();
			}
			return (active.textContent || "").trim();
		}

		/** 清空 DSH 聊天输入框（仅操作输入框选区）。 */
		function clearComposerPrompt() {
			if (typeof document === "undefined") return;
			const active = document.querySelector('[data-composer-input="true"], [data-lexical-editor="true"], [contenteditable="true"], textarea');
			if (!active) return;
			if (typeof HTMLTextAreaElement !== "undefined" && active instanceof HTMLTextAreaElement) {
				const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
				if (setter) setter.call(active, "");
				else active.value = "";
				active.dispatchEvent(new Event("input", { bubbles: true }));
				return;
			}
			if ((active.textContent || "").length === 0) return;
			if (typeof active.focus === "function") active.focus();
			if (document.activeElement !== active) return;
			try {
				if (typeof window !== "undefined" && typeof window.getSelection === "function" && typeof document.createRange === "function") {
					const sel = window.getSelection();
					if (sel) {
						const range = document.createRange();
						range.selectNodeContents(active);
						sel.removeAllRanges();
						sel.addRange(range);
						document.dispatchEvent(new Event("selectionchange"));
					}
				}
				if (typeof document.execCommand === "function") {
					document.execCommand("delete", false, undefined);
				}
			} catch (error) {
				/* 降级：不破坏页面选区 */
			}
		}

		/** 回填并尝试自动点击 DSH 发送按钮（无可用发送按钮时保留已回填文本）。 */
		function submitComposerPrompt(text) {
			if (typeof document === "undefined" || typeof text !== "string" || text.length === 0) return;
			const attemptSend = (tries) => {
				const card = document.querySelector('[data-composer-card="true"]') || document;
				const buttons = [...card.querySelectorAll("button:not([disabled])")];
				const sendBtn = buttons.find((btn) => {
					const label = (btn.getAttribute("aria-label") || btn.getAttribute("title") || "").trim();
					if (/发送|send/i.test(label) && !/停止|stop|取消|cancel/i.test(label)) return true;
					return false;
				});
				if (sendBtn) {
					sendBtn.click();
					return;
				}
				if (tries > 0) setTimeout(() => attemptSend(tries - 1), 80);
			};
			const tryRefill = (attemptsLeft) => {
				if (readComposerPromptText() === text.trim() || refillComposerPrompt(text)) {
					setTimeout(() => attemptSend(4), 100);
					return;
				}
				if (attemptsLeft > 0) setTimeout(() => tryRefill(attemptsLeft - 1), 60);
			};
			setTimeout(() => tryRefill(6), 60);
		}

		/** 从用户消息气泡中提取纯文本（不修改 React 管理的 DOM）。 */
		function readBubblePromptText(bubble) {
			if (!bubble || typeof bubble.cloneNode !== "function") return "";
			const clone = bubble.cloneNode(true);
			const noise = clone.querySelectorAll ? clone.querySelectorAll("button, time, [data-dtree-inline-editor]") : [];
			for (const el of noise) el.remove?.();
			return (clone.textContent || "").trim();
		}

		/** 原生 <dialog> 级联检查点回滚确认弹层：支持 3 项选择（回滚并从这里开始 / 不回滚，从这里开始 / 关闭取消）。 */
		function CheckpointRollbackDialog({ state, t, onCancel, onRollbackAndStart, onKeepFilesAndStart }) {
			const dialogRef = useRef(null);
			const pressedOutsideRef = useRef(false);
			const [skipPaths, setSkipPaths] = useState(() => new Set());
			const open = Boolean(state);
			const preview = state?.preview ?? null;

			useEffect(() => {
				setSkipPaths(new Set());
			}, [state?.targetTurn, state?.preview]);

			useEffect(() => {
				const dialog = dialogRef.current;
				if (!dialog) return undefined;
				if (open) {
					if (typeof dialog.showModal === "function" && !dialog.open) {
						try {
							dialog.showModal();
						} catch (error) {
							/* 若宿主环境不支持 showModal 则回退 */
						}
					}
					return undefined;
				}
				if (typeof dialog.close === "function" && dialog.open) {
					dialog.close();
				}
				return undefined;
			}, [open]);

			useEffect(() => {
				if (!open || typeof HTMLDialogElement === "undefined") return undefined;
				if ("closedBy" in HTMLDialogElement.prototype) return undefined;
				const dialog = dialogRef.current;
				if (!dialog) return undefined;
				const outside = (event) => {
					const rect = dialog.getBoundingClientRect();
					return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
				};
				const onDown = (event) => { pressedOutsideRef.current = outside(event); };
				const onUp = (event) => {
					if (pressedOutsideRef.current && outside(event)) onCancel();
					pressedOutsideRef.current = false;
				};
				dialog.addEventListener("pointerdown", onDown);
				dialog.addEventListener("pointerup", onUp);
				return () => {
					dialog.removeEventListener("pointerdown", onDown);
					dialog.removeEventListener("pointerup", onUp);
				};
			}, [open, onCancel]);

			if (!state) return null;
			const busy = state.loading === true || state.submitting === true;
			const actionable = preview && Array.isArray(preview.actions)
				? preview.actions.filter((item) => item.action !== "skip-unchanged")
				: [];
			const blocked = preview && Array.isArray(preview.blockedReasons) ? preview.blockedReasons : [];
			const canSubmit = Boolean(preview && preview.canExecute && !busy);
			const affectedLabel = preview && Array.isArray(preview.affectedTurns) && preview.affectedTurns.length > 0
				? preview.affectedTurns.join(", ")
				: String(state.targetTurn);

			const toggleOverwrite = (relPath, checked) => {
				setSkipPaths((current) => {
					const next = new Set(current);
					if (checked) next.delete(relPath);
					else next.add(relPath);
					return next;
				});
			};

			return jsxs("dialog", {
				ref: dialogRef,
				className: "dtree-confirm-dialog dtree-rollback-dialog",
				closedby: "any",
				"aria-labelledby": "dtree-rollback-title",
				onCancel: (event) => {
					event.preventDefault();
					if (!state.submitting) onCancel();
				},
				onClose: () => {
					const dialog = dialogRef.current;
					if (dialog) dialog.returnValue = "";
				},
				children: [
					jsxs("div", {
						className: "dtree-dialog-header",
						children: [
							jsx("h1", {
								id: "dtree-rollback-title",
								className: "dtree-confirm-title",
								children: t("rollback.dialogTitle", { turn: String(state.targetTurn) }),
							}),
							jsx("button", {
								type: "button",
								className: "dtree-dialog-close",
								"aria-label": t("rollback.close"),
								title: t("rollback.close"),
								disabled: state.submitting === true,
								onClick: onCancel,
								children: "×",
							}),
						],
					}),
					state.loading
						? jsx("p", { className: "dtree-confirm-body", children: t("rollback.loading") })
						: state.error
							? jsx("p", { className: "dtree-rollback-error", children: state.error })
							: jsxs(React.Fragment, {
								children: [
									jsx("p", {
										className: "dtree-confirm-body",
										children: t("rollback.summary", {
											turns: affectedLabel,
											targetTurn: String(state.targetTurn),
											count: String(actionable.length),
										}),
									}),
									jsx("p", {
										className: "dtree-rollback-note",
										children: t("rollback.contextNote"),
									}),
									preview && preview.acceptedCount > 0
										? jsx("p", {
											className: "dtree-rollback-warn",
											children: t("rollback.acceptedWarn", { count: String(preview.acceptedCount) }),
										})
										: null,
									blocked.length > 0
										? jsx("div", {
											className: "dtree-rollback-blocked",
											children: blocked.map((reason, idx) => jsx("div", { children: reason }, `blk-${idx}`)),
										})
										: null,
									actionable.length > 0
										? jsx("ul", {
											className: "dtree-rollback-list",
											children: actionable.map((item) => {
												const overwriteChecked = !skipPaths.has(item.path);
												return jsxs("li", {
													className: "dtree-rollback-item",
													children: [
														jsxs("div", {
															className: "dtree-rollback-item-main",
															children: [
																jsx(FileTypeIcon, { path: item.path, size: 15 }),
																jsx("span", { className: "dtree-rollback-path", title: item.path, children: item.path }),
																item.action === "delete"
																	? jsx("span", { className: "dtree-rb-badge", "data-tone": "blocked", children: t("review.deleted") })
																	: null,
																item.acceptedWillRevert
																	? jsx("span", { className: "dtree-rb-badge", "data-tone": "accepted", children: t("rollback.acceptedBadge") })
																	: null,
																item.conflictManualEdit
																	? jsx("span", { className: "dtree-rb-badge", "data-tone": "conflict", children: t("rollback.conflictBadge") })
																	: null,
																item.action === "missing-blob" || item.action === "unrecoverable"
																	? jsx("span", { className: "dtree-rb-badge", "data-tone": "blocked", children: t("rollback.blockedBadge") })
																	: null,
															],
														}),
														item.conflictManualEdit
															? jsxs("label", {
																className: "dtree-rollback-check",
																children: [
																	jsx("input", {
																		type: "checkbox",
																		className: "dtree-rollback-checkbox",
																		checked: overwriteChecked,
																		disabled: busy,
																		onChange: (event) => toggleOverwrite(item.path, event.target.checked),
																	}),
																	jsx("span", { children: t("rollback.overwriteLabel") }),
																],
															})
															: null,
													],
												}, item.path);
											}),
										})
										: jsx("p", { className: "dtree-confirm-body", children: t("rollback.noFileChanges") }),
								],
							}),
					jsxs("div", {
						className: "dtree-confirm-actions",
						children: [
							jsx("button", {
								type: "button",
								className: "dtree-session-undo",
								autoFocus: true,
								disabled: busy,
								onClick: onKeepFilesAndStart,
								children: t("rollback.keepAndStart"),
							}),
							jsx("button", {
								type: "button",
								className: "dtree-confirm-danger",
								disabled: !canSubmit,
								onClick: () => onRollbackAndStart([...skipPaths]),
								children: state.submitting ? t("rollback.executing") : t("rollback.revertAndStart"),
							}),
						],
					}),
				],
			});
		}

		/** 原生 <dialog> 确认弹层（遵循 modal 焦点与滚动隔离，避免 VS Code Webview 禁用 window.confirm）。 */
		function RevertConfirmDialog({ confirm, t, onCancel, onConfirm }) {
			const dialogRef = useRef(null);
			const open = Boolean(confirm);

			useEffect(() => {
				const dialog = dialogRef.current;
				if (!dialog) return undefined;
				if (open) {
					if (typeof dialog.showModal === "function" && !dialog.open) {
						try {
							dialog.showModal();
						} catch (error) {
							/* 若宿主环境不支持 showModal 则回退到 open 属性 */
						}
					}
					return undefined;
				}
				if (typeof dialog.close === "function" && dialog.open) {
					dialog.close();
				}
				return undefined;
			}, [open]);

			useEffect(() => {
				if (!open || typeof window === "undefined") return undefined;
				const dialog = dialogRef.current;
				if (dialog && typeof dialog.showModal === "function") return undefined;
				const onKey = (event) => {
					if (event.key === "Escape") onCancel();
				};
				window.addEventListener("keydown", onKey);
				return () => window.removeEventListener("keydown", onKey);
			}, [open, onCancel]);

			if (!confirm) return null;
			const message = confirm.kind === "session"
				? t("review.confirmSession", { count: String(confirm.count) })
				: confirm.kind === "dir"
					? t("review.confirmDir", { name: confirm.name, count: String(confirm.reviews.length) })
					: t("review.confirmFile", { name: confirm.name });

			return jsxs("dialog", {
				ref: dialogRef,
				className: "dtree-confirm-dialog",
				closedby: "any",
				"aria-labelledby": "dtree-confirm-title",
				onCancel: (event) => {
					event.preventDefault();
					onCancel();
				},
				onClose: () => {
					const dialog = dialogRef.current;
					if (dialog) dialog.returnValue = "";
				},
				onClick: (event) => {
					if (event.target === dialogRef.current) onCancel();
				},
				children: [
					jsx("h2", { id: "dtree-confirm-title", className: "dtree-confirm-title", children: t("review.confirmTitle") }),
					jsx("p", { className: "dtree-confirm-body", children: message }),
					jsxs("div", { className: "dtree-confirm-actions", children: [
						jsx("button", {
							type: "button",
							className: "dtree-session-undo",
							autoFocus: true,
							onClick: onCancel,
							children: t("review.cancel"),
						}),
						jsx("button", {
							type: "button",
							className: "dtree-confirm-danger",
							onClick: onConfirm,
							children: t("review.confirmAction"),
						}),
					] }),
				],
			});
		}

		/** 改动文件卡片（轮次级，严格只读历史记录）。 */
		function ChangedTreeCard({ summary, openReview, deliveredKeys, rolledBack, t }) {
			const [expanded, setExpanded] = useState(false);
			const [cardOpen, setCardOpen] = useState(true);
			const [manual, setManual] = useState(() => new Map());
			const [activeId, setActiveId] = useState(null);
			const cardRef = useRef(null);
			const treeRef = useRef(null);
			const focusAfterRender = useRef(null);
			const { mode, setMode } = useViewMode(cardRef);

			const files = useMemo(
				() => (summary.files || []).map((file, index) => ({ ...file, index })),
				[summary],
			);
			const built = useMemo(() => buildForest(files), [files]);
			const flatRows = useMemo(
				() => files.map((file) => ({ node: fileNode(`flat:${file.index}`, file.display || file.path, file), depth: 0 })),
				[files],
			);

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

			const treeRows = useMemo(() => visibleRows(built, isOpen), [built, isOpen]);
			const all = mode === "flat" && files.length > 1 ? flatRows : treeRows;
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
					"data-rolled-back": rolledBack ? true : undefined,
					children: jsx(CardHeader, {
						summary,
						single: file,
						rolledBack,
						t,
						onClick: () => openReview(0),
					}),
				});
			}

			const foldable = all.length > BUDGET_ROWS || expanded;
			const flatMode = mode === "flat" && files.length > 1;
			return jsxs("div", {
				ref: cardRef,
				className: "dtree-card",
				"data-dtree-changes": true,
				"data-view-mode": flatMode ? "flat" : "tree",
				"data-rolled-back": rolledBack ? true : undefined,
				children: [
					jsx(CardHeader, {
						summary,
						rolledBack,
						cardOpen,
						showModeToggle: files.length > 1,
						mode,
						setMode,
						t,
						onClick: () => setCardOpen((v) => !v),
					}),
					cardOpen
						? jsx("div", {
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
										flatMode,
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
						})
						: null,
					cardOpen && foldable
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

		/** 轮次级卡片头部：紧凑 34px 顶栏，悬停不隐藏变更数字。 */
		function CardHeader({ summary, single, rolledBack, cardOpen = true, showModeToggle = false, mode = "tree", setMode, t, onClick }) {
			const label = single === undefined
				? t("changes.title", { count: String(summary.total) })
				: t("changes.singleTitle", { name: single.display.split("/").pop() });
			return jsxs("div", {
				className: "dtree-head",
				role: "button",
				tabIndex: 0,
				onClick,
				onKeyDown: (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						onClick();
					}
				},
				"aria-label": single === undefined ? t("changes.openReview") : t("changes.viewDiff", { name: single.display }),
				children: [
					jsx("span", { className: "dtree-head-chevron", "data-open": cardOpen ? true : undefined, "aria-hidden": "true", children: jsx(IconChevronRight, {}) }),
					single !== undefined
						? jsx(FileTypeIcon, { path: single.path, size: 14 })
						: null,
					jsx("span", { className: "dtree-title", children: label }),
					rolledBack ? jsx("span", { className: "dtree-rb-badge", "data-tone": "rewound", children: t("rollback.rewoundBadge") }) : null,
					showModeToggle && typeof setMode === "function" ? renderModeToggle(mode, setMode) : null,
					summary.synthetic === true && (summary.added || 0) === 0 && (summary.deleted || 0) === 0
						? null
						: jsxs("span", { className: "dtree-count dtree-head-nums", children: [
							jsx("span", { className: "dtree-add", children: `+${GROUPED.format(summary.added || 0)}` }),
							jsx("span", { className: "dtree-del", children: `−${GROUPED.format(summary.deleted || 0)}` }),
						] }),
				],
			});
		}

		/** 会话级审阅行（与交付面板同构）：2px 状态竖条 + 类型图标 + 文件名 | 右对齐 +a −d + 悬停平滑显露 ✓/↶。 */
		function SessionReviewRow({ row, isDir, flatMode, open, pendingReviews, t, tabIndex, onActivate, onFocusRow, onKeep, onRequestUndo }) {
			const rawName = isDir && row.node.rootKey === "ws" && row.node.name === "" ? t("tree.workspace") : row.node.name;
			const parts = isDir ? chainParts(rawName) : splitDirAndFile(row.node.display || row.node.name);
			const title = isDir ? row.node.name : row.node.display;
			const FolderIcon = open ? IconFolderOpen : IconFolderClose;
			const depth = flatMode ? 0 : row.depth;
			const keepAria = isDir
				? t("review.keepDir", { name: rawName, count: String(pendingReviews.length) })
				: t("review.keepFile", { name: row.node.name });
			const undoAria = isDir
				? t("review.undoDir", { name: rawName, count: String(pendingReviews.length) })
				: t("review.undoFile", { name: row.node.name });

			return jsxs("div", {
				className: isDir ? "dtree-row dtree-session-row dtree-dir-row" : "dtree-row dtree-session-row dtree-file-row",
				role: "treeitem",
				"data-row-id": row.node.id,
				"data-kind": isDir ? "dir" : "file",
				"data-depth": depth,
				"aria-level": depth + 1,
				...(isDir ? { "aria-expanded": open } : { "aria-selected": false }),
				tabIndex,
				title,
				style: { "--dtree-indent": `${10 + depth * 14}px` },
				onClick: onActivate,
				onFocus: onFocusRow,
				children: [
					!flatMode ? renderIndentGuides(depth, 16) : null,
					isDir ? jsx("span", { className: "dtree-chevron", "aria-hidden": "true", children: jsx(IconChevronRight, {}) }) : null,
					jsx("span", {
						className: "dtree-glyph",
						"aria-hidden": "true",
						children: isDir
							? jsx(FolderIcon, { size: 14 })
							: jsx(FileTypeIcon, { path: row.node.display, size: 14 }),
					}),
					isDir
						? jsxs("span", { className: "dtree-name", children: [
							parts.anc !== "" ? jsx("span", { className: "dtree-anc", children: parts.anc }) : null,
							jsx("span", { className: "dtree-leaf", children: parts.leaf }),
						] })
						: jsxs("span", { className: "dtree-name", children: [
							jsx("span", { className: "dtree-leaf dtree-fname", children: parts.name }),
							flatMode ? jsx("span", { className: "dtree-fdir", children: parts.dir || "根目录" }) : null,
						] }),
					jsxs("span", { className: "dtree-meta", children: [
						isDir ? jsx("span", { className: "dtree-files", children: t("tree.files", { count: String(row.node.count) }) }) : null,
						countsOf(row.node, t, isDir),
						jsxs("span", { className: "dtree-icon-actions", children: [
							jsx("button", {
								type: "button",
								className: "dtree-icon-btn",
								"data-tone": "keep",
								title: keepAria,
								"aria-label": keepAria,
								onClick: (event) => {
									event.stopPropagation();
									onKeep(pendingReviews);
								},
								children: renderKeepIcon(),
							}),
							jsx("button", {
								type: "button",
								className: "dtree-icon-btn",
								"data-tone": "undo",
								title: undoAria,
								"aria-label": undoAria,
								onClick: (event) => {
									event.stopPropagation();
									onRequestUndo({
										kind: isDir ? "dir" : "file",
										name: isDir ? rawName : row.node.display,
										reviews: pendingReviews,
									});
								},
								children: renderUndoIcon(),
							}),
						] }),
					] }),
				],
			});
		}

		/** 会话级审阅树：固定在聊天输入框上方，宽度严格与输入框一致，支持行数差异、状态图标、按基线保留与确认撤销。 */
		function SessionReviewTree(props) {
			const { sessionId, ctx } = props;
			const t = useMemo(() => (typeof props.t === "function" ? props.t : makeTranslator(ctx)), [ctx, props.t]);
			const turnChangesUi = getTurnChangesUi(ctx);
			const [tcSnapshot, setTcSnapshot] = useState(() => (turnChangesUi ? turnChangesUi.snapshot?.() : null));
			const [rollbackState, setRollbackState] = useState(null);
			const [, setDiffTick] = useState(0);
			const [panelOpen, setPanelOpen] = useState(true);
			const [manual, setManual] = useState(() => new Map());
			const [activeId, setActiveId] = useState(null);
			const [confirmState, setConfirmState] = useState(null);
			const wrapRef = useRef(null);
			const treeRef = useRef(null);
			const focusAfterRender = useRef(null);
			const { mode, setMode } = useViewMode(wrapRef);
			const activeEditorRef = useRef(null);
			const tcSnapshotRef = useRef(tcSnapshot);
			tcSnapshotRef.current = tcSnapshot;

			const closeInlineEditor = useCallback((opts) => {
				const current = activeEditorRef.current;
				if (!current) return;
				activeEditorRef.current = null;
				current.cleanup?.();
				current.bubble?.removeAttribute?.("data-dtree-editing");
				current.spacer?.remove?.();
				if (current.card) {
					current.card.removeAttribute("data-dtree-docked");
					current.card.style.transform = current.prevTransform;
					current.card.style.zIndex = current.prevZIndex;
					current.card.style.position = current.prevPosition;
				}
				for (const el of current.hiddenSiblings || []) {
					el.removeAttribute("data-dtree-dock-hidden");
				}
				current.seat?.removeAttribute?.("data-dtree-composer-docked");
				if (opts?.restoreDraft === true) {
					const draft = current.prevDraft || "";
					if (draft.length > 0) setTimeout(() => refillComposerPrompt(draft), 40);
					else setTimeout(() => clearComposerPrompt(), 40);
				}
			}, []);

			const openBubbleRollback = useCallback((targetTurn, editedPrompt) => {
				if (!turnChangesUi || typeof turnChangesUi.checkpointPreview !== "function") {
					closeInlineEditor({ restoreDraft: false });
					submitComposerPrompt(editedPrompt);
					return;
				}
				setRollbackState({ targetTurn, editedPrompt, loading: true, submitting: false, preview: null, error: null });
				void turnChangesUi.checkpointPreview(sessionId, targetTurn)
					.then((preview) => {
						setRollbackState({ targetTurn, editedPrompt, loading: false, submitting: false, preview, error: null });
					})
					.catch((error) => {
						setRollbackState({
							targetTurn,
							editedPrompt,
							loading: false,
							submitting: false,
							preview: null,
							error: error instanceof Error ? error.message : String(error),
						});
					});
			}, [closeInlineEditor, sessionId, turnChangesUi]);

			useEffect(() => {
				if (typeof document === "undefined") return undefined;
				const onDocClick = (event) => {
					const target = event.target;
					if (!target || typeof target.closest !== "function") return;
					if (document.querySelector("dialog[open]")) return;
					if (target.closest('[data-composer-card="true"], [data-dtree-inline-editor], dialog')) return;
					if (target.closest('[role="listbox"], [role="menu"], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [popover]')) return;
					if (target.closest("button, a, input, textarea")) return;
					const bubble = target.closest('[data-chat-flow-kind="user"] [data-message-bubble]');
					if (!bubble) {
						if (activeEditorRef.current) {
							closeInlineEditor({ restoreDraft: true });
						}
						return;
					}
					const selection = typeof window !== "undefined" && typeof window.getSelection === "function"
						? String(window.getSelection()?.toString() || "").trim()
						: "";
					if (selection.length > 0) return;
					const flowItem = bubble.closest('[data-chat-flow-kind="user"][data-chat-turn]');
					const rawTurn = flowItem?.getAttribute?.("data-chat-turn");
					const targetTurn = rawTurn !== null && rawTurn !== undefined && /^\d+$/.test(rawTurn) ? Number(rawTurn) : undefined;
					if (targetTurn === undefined || targetTurn < 1) return;

					const card = document.querySelector('[data-composer-card="true"]');
					const seat = card?.closest?.("[data-composer-seat]") || null;
					if (!card) return;

					const turnRec = findTurnRecord(tcSnapshotRef.current, sessionId, targetTurn);
					const initialText = (turnRec && typeof turnRec.promptPreview === "string" && turnRec.promptPreview.length > 0)
						? turnRec.promptPreview
						: readBubblePromptText(bubble);

					if (activeEditorRef.current) {
						closeInlineEditor({ restoreDraft: true });
					}
					const prevDraft = readComposerPromptText();
					const prevTransform = card.style.transform || "";
					const prevZIndex = card.style.zIndex || "";
					const prevPosition = card.style.position || "";

					bubble.setAttribute("data-dtree-editing", "true");
					const spacer = document.createElement("div");
					spacer.className = "dtree-dock-spacer";
					spacer.setAttribute("data-dtree-inline-editor", "true");

					const caption = document.createElement("div");
					caption.className = "dtree-dock-caption";
					const hint = document.createElement("span");
					hint.textContent = t("rollback.dockHint", { turn: String(targetTurn) });
					caption.appendChild(hint);

					const slot = document.createElement("div");
					slot.className = "dtree-dock-slot";
					spacer.appendChild(caption);
					spacer.appendChild(slot);
					bubble.parentElement?.insertBefore(spacer, bubble.nextSibling);

					card.setAttribute("data-dtree-docked", "true");
					card.style.position = "relative";
					card.style.zIndex = "24";
					seat?.setAttribute("data-dtree-composer-docked", "true");
					const hiddenSiblings = [];
					let cursor = card;
					while (cursor && seat && cursor !== seat && cursor.parentElement) {
						for (const sibling of cursor.parentElement.children) {
							if (sibling === cursor) continue;
							sibling.setAttribute("data-dtree-dock-hidden", "true");
							hiddenSiblings.push(sibling);
						}
						cursor = cursor.parentElement;
					}

					let currentDy = 0;
					let rafId = 0;
					const syncPosition = () => {
						rafId = 0;
						const cardRect = card.getBoundingClientRect();
						const slotRect = slot.getBoundingClientRect();
						slot.style.height = `${Math.ceil(cardRect.height)}px`;
						const naturalTop = cardRect.top - currentDy;
						const nextDy = Math.round(slotRect.top - naturalTop);
						if (nextDy !== currentDy) {
							currentDy = nextDy;
							card.style.transform = `translate3d(0, ${nextDy}px, 0)`;
						}
					};
					const scheduleSync = () => {
						if (rafId !== 0) return;
						rafId = typeof requestAnimationFrame === "function"
							? requestAnimationFrame(syncPosition)
							: setTimeout(syncPosition, 16);
					};

					const triggerSubmit = () => {
						const trimmed = readComposerPromptText();
						if (!trimmed) return;
						openBubbleRollback(targetTurn, trimmed);
					};

					const onKeyDown = (keyEvent) => {
						if (document.querySelector("dialog[open]")) return;
						if (keyEvent.key === "Escape") {
							keyEvent.preventDefault();
							keyEvent.stopPropagation();
							closeInlineEditor({ restoreDraft: true });
							return;
						}
						if (keyEvent.key === "Enter" && !keyEvent.shiftKey && !keyEvent.isComposing) {
							const insideInput = keyEvent.target && typeof keyEvent.target.closest === "function"
								&& keyEvent.target.closest('[data-composer-input="true"], [data-lexical-editor="true"], [contenteditable="true"], textarea');
							if (!insideInput) return;
							keyEvent.preventDefault();
							keyEvent.stopPropagation();
							triggerSubmit();
						}
					};

					const onCardClick = (clickEvent) => {
						if (document.querySelector("dialog[open]")) return;
						const btn = clickEvent.target && typeof clickEvent.target.closest === "function"
							? clickEvent.target.closest("button:not([disabled])")
							: null;
						if (!btn) return;
						const label = (btn.getAttribute("aria-label") || btn.getAttribute("title") || "").trim();
						if (/发送|send/i.test(label) && !/停止|stop|取消|cancel/i.test(label)) {
							clickEvent.preventDefault();
							clickEvent.stopPropagation();
							triggerSubmit();
						}
					};

					card.addEventListener("keydown", onKeyDown, true);
					card.addEventListener("click", onCardClick, true);
					window.addEventListener("scroll", scheduleSync, { capture: true, passive: true });
					window.addEventListener("resize", scheduleSync, { passive: true });
					const ro = typeof ResizeObserver === "function" ? new ResizeObserver(scheduleSync) : null;
					ro?.observe(card);

					const cleanup = () => {
						if (rafId !== 0 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
						card.removeEventListener("keydown", onKeyDown, true);
						card.removeEventListener("click", onCardClick, true);
						window.removeEventListener("scroll", scheduleSync, true);
						window.removeEventListener("resize", scheduleSync);
						ro?.disconnect();
					};

					activeEditorRef.current = {
						bubble,
						spacer,
						card,
						seat,
						prevDraft,
						prevTransform,
						prevZIndex,
						prevPosition,
						hiddenSiblings,
						cleanup,
					};

					const refillAndFocus = (tries) => {
						if (!activeEditorRef.current || activeEditorRef.current.bubble !== bubble) return;
						if (initialText.length > 0 && !refillComposerPrompt(initialText) && tries > 0) {
							setTimeout(() => refillAndFocus(tries - 1), 50);
							return;
						}
						if (initialText.length === 0) clearComposerPrompt();
						syncPosition();
						setTimeout(syncPosition, 60);
					};
					refillAndFocus(4);
					syncPosition();
				};
				document.addEventListener("click", onDocClick);
				return () => {
					document.removeEventListener("click", onDocClick);
					closeInlineEditor({ restoreDraft: true });
				};
			}, [closeInlineEditor, openBubbleRollback, sessionId, t]);

			const cancelBubbleRollback = useCallback(() => {
				setRollbackState(null);
				closeInlineEditor({ restoreDraft: true });
			}, [closeInlineEditor]);

			const executeBubbleChoice = useCallback((mode, skipConflictPaths) => {
				if (!rollbackState || !turnChangesUi || typeof turnChangesUi.rollbackToTurn !== "function") return;
				const { targetTurn, editedPrompt } = rollbackState;
				setRollbackState((cur) => (cur ? { ...cur, submitting: true, error: null } : null));
				const keepFiles = mode === "keep";
				void turnChangesUi.rollbackToTurn({
					sessionId,
					targetTurn,
					overwriteConflicts: true,
					revertAccepted: true,
					rewindContext: true,
					keepFiles,
					skipConflictPaths: keepFiles ? [] : skipConflictPaths,
				})
					.then((res) => {
						if (!res || res.ok !== true) {
							setRollbackState((cur) => (cur
								? {
									...cur,
									submitting: false,
									error: res && Array.isArray(res.blockedReasons) && res.blockedReasons.length > 0
										? res.blockedReasons.join("; ")
										: t("rollback.failed"),
								}
								: null));
							return;
						}
						setRollbackState(null);
						closeInlineEditor({ restoreDraft: false });
						submitComposerPrompt(editedPrompt || res.promptPreview || "");
					})
					.catch((error) => {
						setRollbackState((cur) => (cur
							? { ...cur, submitting: false, error: error instanceof Error ? error.message : String(error) }
							: null));
					});
			}, [closeInlineEditor, rollbackState, sessionId, t, turnChangesUi]);

			useEffect(() => {
				if (!turnChangesUi) return undefined;
				const off = turnChangesUi.subscribe((next) => setTcSnapshot(next));
				void turnChangesUi.refresh?.().catch(() => undefined);
				return () => off();
			}, [turnChangesUi]);

			useEffect(() => {
				const onDiff = () => setDiffTick((tick) => tick + 1);
				diffCountListeners.add(onDiff);
				return () => diffCountListeners.delete(onDiff);
			}, []);

			const pending = useMemo(
				() => sessionPendingEntries(tcSnapshot, sessionId),
				[tcSnapshot, sessionId],
			);

			useEffect(() => {
				for (const entry of pending) {
					if (entry.binary === true) continue;
					if (typeof entry.added === "number" && typeof entry.deleted === "number") continue;
					void loadDiffCount(diffCacheKey(entry), entry.path, entry.sessionId ?? sessionId);
				}
			}, [pending, sessionId]);

			const resolutionMap = useMemo(() => {
				const map = new Map();
				for (const entry of pending) {
					map.set(keyOf(entry.path), {
						resolution: "pending",
						action: entry.action || "modified",
						sessionId: entry.sessionId,
						turn: entry.turn,
						path: entry.path,
					});
				}
				return map;
			}, [pending]);

			const files = pending.map((entry, index) => {
				const hasHostCounts = typeof entry.added === "number" && typeof entry.deleted === "number";
				const cached = hasHostCounts ? null : diffCountCache.get(diffCacheKey(entry));
				const hasCachedCounts = cached !== null && cached !== undefined && cached !== "error";
				const known = hasHostCounts || hasCachedCounts;
				return {
					path: entry.path,
					display: entry.path,
					added: hasHostCounts ? entry.added : (hasCachedCounts ? cached.added : 0),
					deleted: hasHostCounts ? entry.deleted : (hasCachedCounts ? cached.deleted : 0),
					binary: entry.binary === true,
					oversized: false,
					synthetic: !known,
					index,
				};
			});
			const totals = files.reduce(
				(acc, file) => ({
					added: acc.added + file.added,
					deleted: acc.deleted + file.deleted,
					known: acc.known || (!file.synthetic && !file.binary),
				}),
				{ added: 0, deleted: 0, known: false },
			);
			const built = useMemo(() => buildForest(files), [files]);
			const flatRows = useMemo(
				() => files.map((file) => ({ node: fileNode(`sflat:${file.index}`, file.display || file.path, file), depth: 0 })),
				[files],
			);

			const isOpen = useCallback(
				(node) => {
					const manualState = manual.get(node.id);
					if (manualState !== undefined) return manualState;
					if (node.isRoot === true) return true;
					return autoOpen(node);
				},
				[manual],
			);

			const treeRows = useMemo(() => visibleRows(built, isOpen), [built, isOpen]);
			const flatMode = mode === "flat" && files.length > 1;
			const rows = flatMode ? flatRows : treeRows;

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

			const runTask = useCallback((task) => {
				if (task && typeof task.catch === "function") void task.catch(() => undefined);
			}, []);

			const keepReviews = useCallback((reviews) => {
				if (!turnChangesUi || !Array.isArray(reviews)) return;
				for (const review of reviews) {
					if (!review || !review.path) continue;
					runTask(turnChangesUi.accept?.(review.path, review.sessionId ?? sessionId));
				}
			}, [turnChangesUi, sessionId, runTask]);

			const undoReviews = useCallback((reviews) => {
				if (!turnChangesUi || !Array.isArray(reviews)) return;
				for (const review of reviews) {
					if (!review || !review.path) continue;
					runTask(turnChangesUi.reject?.(review.path, review.sessionId ?? sessionId));
				}
			}, [turnChangesUi, sessionId, runTask]);

			const keepAll = useCallback(() => {
				if (!turnChangesUi) return;
				if (typeof sessionId === "string" && sessionId !== "") {
					runTask(turnChangesUi.acceptAll?.(sessionId));
					return;
				}
				keepReviews(pending);
			}, [turnChangesUi, sessionId, keepReviews, pending]);

			const handleConfirmUndo = useCallback(() => {
				if (!confirmState) return;
				const current = confirmState;
				setConfirmState(null);
				if (current.kind === "session") {
					if (typeof sessionId === "string" && sessionId !== "") {
						runTask(turnChangesUi?.rejectAll?.(sessionId));
						return;
					}
					undoReviews(pending);
					return;
				}
				undoReviews(current.reviews);
			}, [confirmState, sessionId, turnChangesUi, undoReviews, pending]);

			const openIncrementalDiff = useCallback((file) => {
				if (!turnChangesUi || typeof turnChangesUi.openDiff !== "function") return;
				const review = resolutionMap.get(keyOf(file.display || file.path));
				turnChangesUi.openDiff({
					path: review?.path || file.display || file.path,
					sessionId: review?.sessionId ?? sessionId,
				});
			}, [turnChangesUi, resolutionMap, sessionId]);

			const toggleDir = useCallback((node, keepFocus) => {
				setManual((current) => {
					const next = new Map(current);
					next.set(node.id, !isOpen(node));
					return next;
				});
				setActiveId(node.id);
				if (keepFocus) focusAfterRender.current = node.id;
			}, [isOpen]);

			const onKeyDown = useCallback((event) => {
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
						else openIncrementalDiff(row.node);
						return;
					default:
						return;
				}
			}, [activeId, isOpen, openIncrementalDiff, rows, toggleDir]);

			const lastRollback = sessionId && tcSnapshot && tcSnapshot.rollbacks
				? tcSnapshot.rollbacks[sessionId]
				: null;

			if (pending.length === 0 && !lastRollback && !rollbackState) return null;

			const undoLastRollback = () => {
				if (!lastRollback || !turnChangesUi || typeof turnChangesUi.undoRollback !== "function") return;
				void turnChangesUi.undoRollback({ sessionId, rollbackId: lastRollback.id })
					.then((res) => {
						if (res && typeof turnChangesUi.refresh === "function") void turnChangesUi.refresh().catch(() => undefined);
					})
					.catch(() => undefined);
			};

			return jsxs(React.Fragment, {
				children: [
					lastRollback
						? jsx("div", {
							className: "dtree-session-wrap",
							children: jsxs("div", {
								className: "dtree-rollback-bar",
								children: [
									jsx("span", {
										className: "dtree-rollback-bar-text",
										children: t("rollback.undoBar", { turn: String(lastRollback.targetTurn) }),
									}),
									jsx("button", {
										type: "button",
										className: "dtree-session-undo",
										onClick: undoLastRollback,
										children: t("rollback.undoAction"),
									}),
								],
							}),
						})
						: null,
					pending.length > 0
						? jsx("div", {
						ref: wrapRef,
						className: "dtree-session-wrap",
						"data-dtree-session": true,
						"data-view-mode": flatMode ? "flat" : "tree",
						children: jsxs("div", {
							className: "dtree-session-card",
							"data-open": panelOpen ? true : undefined,
							children: [
								jsx("div", {
									className: panelOpen ? "dtree-session-panel is-open" : "dtree-session-panel",
									"aria-hidden": !panelOpen,
									children: jsx("div", {
										ref: treeRef,
										className: "dtree-session-tree",
										role: "tree",
										"aria-label": t("review.sessionAria"),
										onKeyDown,
										children: panelOpen
											? rows.map((row, index) => {
												const isDir = row.node.kind === "dir";
												const pendingReviews = collectPendingFiles(row.node, resolutionMap);
												return jsx(
													SessionReviewRow,
													{
														row,
														isDir,
														flatMode,
														open: isDir ? isOpen(row.node) : false,
														pendingReviews,
														t,
														tabIndex: activeId === null ? (index === 0 ? 0 : -1) : activeId === row.node.id ? 0 : -1,
														onActivate: () => {
															if (isDir) toggleDir(row.node, false);
															else openIncrementalDiff(row.node);
														},
														onFocusRow: () => setActiveId(row.node.id),
														onKeep: keepReviews,
														onRequestUndo: (req) => setConfirmState(req),
													},
													row.node.id,
												);
											})
											: null,
									}),
								}),
								jsxs("div", {
									className: "dtree-session-head",
									children: [
										jsxs("button", {
											type: "button",
											className: "dtree-session-toggle",
											"aria-expanded": panelOpen,
											onClick: () => setPanelOpen((value) => !value),
											children: [
												jsx("span", {
													className: "dtree-session-chevron",
													"data-open": panelOpen ? true : undefined,
													"aria-hidden": "true",
													children: jsx(IconChevronRight, {}),
												}),
												jsx("span", {
													className: "dtree-session-title",
													children: t("review.sessionTitle", { count: String(pending.length) }),
												}),
												totals.known
													? jsxs("span", { className: "dtree-count dtree-session-count", children: [
														jsx("span", { className: "dtree-add", children: `+${GROUPED.format(totals.added)}` }),
														jsx("span", { className: "dtree-del", children: `−${GROUPED.format(totals.deleted)}` }),
													] })
													: null,
											],
										}),
										panelOpen && pending.length > 1 ? renderModeToggle(mode, setMode) : null,
										jsxs("div", {
											className: "dtree-session-actions",
											children: [
												jsx("button", {
													type: "button",
													className: "dtree-session-undo",
													onClick: (event) => {
														event.stopPropagation();
														setConfirmState({ kind: "session", count: pending.length });
													},
													children: t("review.undo"),
												}),
												jsx("button", {
													type: "button",
													className: "dtree-session-keep",
													onClick: (event) => {
														event.stopPropagation();
														keepAll();
													},
													children: t("review.keep"),
												}),
											],
										}),
									],
								}),
							],
						}),
					})
					: null,
					jsx(RevertConfirmDialog, {
						confirm: confirmState,
						t,
						onCancel: () => setConfirmState(null),
						onConfirm: handleConfirmUndo,
					}),
					jsx(CheckpointRollbackDialog, {
						state: rollbackState,
						t,
						onCancel: cancelBubbleRollback,
						onKeepFilesAndStart: () => executeBubbleChoice("keep", []),
						onRollbackAndStart: (skipPaths) => executeBubbleChoice("rollback", skipPaths),
					}),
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

		/** 收尾槽位的入口组件：读 turn data 并软接入 dsh-turn-changes。 */
		function DeliveryTreeTail(props) {
			const { turn, seq, sessionId, openFile, ctx } = props;
			const t = useMemo(() => (typeof props.t === "function" ? props.t : makeTranslator(ctx)), [ctx, props.t]);
			const turnChangesUi = getTurnChangesUi(ctx);
			const [tcSnapshot, setTcSnapshot] = useState(() => (turnChangesUi ? turnChangesUi.snapshot?.() : null));

			useEffect(() => {
				if (!turnChangesUi) return undefined;
				const off = turnChangesUi.subscribe((next) => setTcSnapshot(next));
				void turnChangesUi.refresh?.().catch(() => undefined);
				return () => off();
			}, [turnChangesUi]);

			let data = null;
			try {
				data = turn !== undefined && turn !== null && turn.data !== undefined ? turn.data.get("deliverables") : null;
			} catch (error) {
				data = null;
			}

			const announced = data !== null && data !== undefined && data.changes !== undefined ? data.changes : null;
			const url = announced === null ? null : summaryUrl(sessionId, announced.seq);
			const [rawSummary, setRawSummary] = useState(() => (url === null ? undefined : summaryCache.get(url)));

			useEffect(() => {
				if (url === null) return undefined;
				const sync = () => setRawSummary(summaryCache.get(url));
				sync();
				summaryListeners.add(sync);
				if (summaryCache.get(url) === undefined) void loadSummary(url);
				return () => summaryListeners.delete(sync);
			}, [url]);

			let tailMeta = null;
			try {
				tailMeta = turn !== undefined && turn !== null && turn.data !== undefined ? turn.data.get("turn-tail") : null;
			} catch (error) {
				tailMeta = null;
			}
			const turnNumber = rawSummary && typeof rawSummary === "object" && typeof rawSummary.turn === "number"
				? rawSummary.turn
				: (turn && typeof turn.turn === "number"
					? turn.turn
					: (tailMeta && typeof tailMeta.turn === "number"
						? tailMeta.turn
						: (turn && typeof turn.id === "string" && /^\d+$/.test(turn.id) ? Number(turn.id) : undefined)));
			const turnRecord = useMemo(
				() => (turnNumber !== undefined ? findTurnRecord(tcSnapshot, sessionId, turnNumber) : null),
				[tcSnapshot, sessionId, turnNumber],
			);
			const summary = useMemo(() => mergeSummaryWithTurnChanges(rawSummary, turnRecord), [rawSummary, turnRecord]);
			const resolutionMap = useMemo(
				() => buildResolutionMap(tcSnapshot, sessionId, turnNumber),
				[tcSnapshot, sessionId, turnNumber],
			);

			const openReview = useCallback(
				(index) => {
					if (summary === null) return;
					const file = summary.files[index];
					if (file && turnChangesUi && typeof turnChangesUi.openDiff === "function") {
						const review = resolutionMap.get(keyOf(file.display || file.path));
						const openedExternally = turnChangesUi.openDiff({
							path: review?.path || file.display || file.path,
							sessionId: review?.sessionId ?? sessionId,
							turn: review?.turn ?? summary.turn,
							seq: announced ? announced.seq : undefined,
							index,
						});
						if (openedExternally) return;
					}
					const sidebar = ctx !== undefined && ctx !== null ? ctx.get?.("sidebarRight") : null;
					if (announced && sidebar !== undefined && sidebar !== null && typeof sidebar.openResource === "function") {
						const address = `${REVIEW_ADDRESS}${encodeURIComponent(sessionId)}/${announced.seq}/${summary.turn}`;
						try {
							sidebar.openResource(address, { params: { index } });
							return;
						} catch (error) {
							/* 落到聊天内预览 */
						}
					}
					if (file !== undefined && typeof openFile === "function") openFile(file.path);
				},
				[announced, ctx, openFile, resolutionMap, sessionId, summary, turnChangesUi],
			);

			const presented = useMemo(() => presentedBefore(data !== null && data !== undefined ? data.presented : null, seq), [data, seq]);

			const changedKeys = useMemo(() => {
				const keys = new Set();
				if (summary !== null && Array.isArray(summary.files)) {
					for (const file of summary.files) keys.add(keyOf(file.display || file.path));
				}
				return keys;
			}, [summary]);

			const deliveredChanged = useMemo(() => {
				const keys = new Set();
				for (const file of presented) if (changedKeys.has(keyOf(file.path))) keys.add(keyOf(file.path));
				return keys;
			}, [changedKeys, presented]);

			const hasChanges = summary !== null && Array.isArray(summary.files) && summary.files.length > 0;
			const hasPresented = presented.length > 0;
			if (!hasChanges && !hasPresented) return null;

			const isRolledBack = Boolean(turnRecord && turnRecord.status === "rolled-back");

			return jsxs(React.Fragment, {
				children: [
					hasChanges ? jsx(ChangedTreeCard, {
						summary,
						openReview,
						deliveredKeys: deliveredChanged,
						rolledBack: isRolledBack,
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
.dtree-card{display:flex;flex-direction:column;min-width:0;overflow:hidden;margin-top:6px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-static-neutral-50);color:var(--dsw-alias-label-primary);container-type:inline-size}
body[data-ds-dark-theme] .dtree-card{background:var(--dsw-static-neutral-850)}
.dtree-card[data-single="true"]{border-color:var(--dsw-alias-border-l1)}
.dtree-head{box-sizing:border-box;display:flex;align-items:center;gap:7px;width:100%;min-height:34px;margin:0;padding:4px 10px;border:0;font:inherit;font-size:12px;color:inherit;text-align:left;cursor:pointer;background:var(--dsw-alias-bg-layer-1);transition:background-color .12s}
.dtree-head:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dtree-head:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
.dtree-head-chevron{display:grid;place-items:center;flex:none;width:12px;height:12px;color:var(--dsw-alias-label-tertiary)}
.dtree-head-chevron svg{width:12px;height:12px;rotate:0deg;transition:rotate .14s ease}
.dtree-head-chevron[data-open="true"] svg{rotate:90deg}
.dtree-head-nums{margin-left:auto;font-size:11px}
.dtree-mode-seg{display:inline-flex;align-items:center;flex:none;gap:1px;padding:1px;border-radius:5px;background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 70%,transparent)}
.dtree-mode-seg button{padding:1px 6px;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:10px;line-height:15px;cursor:pointer;transition:background-color .12s,color .12s}
.dtree-mode-seg button.is-on{background:var(--dsw-static-neutral-50);color:var(--dsw-alias-label-primary)}
body[data-ds-dark-theme] .dtree-mode-seg button.is-on{background:var(--dsw-static-neutral-850)}
.dtree-mode-seg button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-1px}
.dtree-session-wrap{box-sizing:border-box;flex:none;width:calc(100% - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-side-clearance,16px));max-width:var(--dsh-composer-card-max-width,912px);margin:0 auto;container-type:inline-size}
.dtree-session-card{display:flex;flex-direction:column;min-width:0;overflow:hidden;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-static-neutral-50);color:var(--dsw-alias-label-primary)}
body[data-ds-dark-theme] .dtree-session-card{background:var(--dsw-static-neutral-850)}
.dtree-session-panel{interpolate-size:allow-keywords;block-size:0;overflow:clip;contain:layout;content-visibility:hidden;background:var(--dsw-static-neutral-50)}
body[data-ds-dark-theme] .dtree-session-panel{background:var(--dsw-static-neutral-850)}
.dtree-session-panel.is-open{block-size:auto;max-block-size:240px;overflow-y:auto;content-visibility:visible;border-bottom:.5px solid var(--dsw-alias-border-l1)}
@media (prefers-reduced-motion:no-preference){.dtree-session-panel{transition:block-size .18s ease-out,content-visibility .18s allow-discrete}}
.dtree-session-head{box-sizing:border-box;display:flex;align-items:center;flex-wrap:nowrap;gap:6px;min-height:30px;padding:3px 8px;background:var(--dsw-alias-bg-layer-1)}
.dtree-session-toggle{box-sizing:border-box;display:inline-flex;align-items:center;gap:5px;flex:0 1 auto;min-width:0;min-block-size:22px;margin:0;padding:1px 4px 1px 2px;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:500;line-height:16px;text-align:left;cursor:pointer;transition:background-color .12s,color .12s}
.dtree-session-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dtree-session-toggle:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-1px}
.dtree-session-lead{display:grid;place-items:center;flex:none;width:13px;height:13px;color:var(--dsw-alias-label-tertiary)}
.dtree-session-chevron{display:grid;place-items:center;flex:none;width:11px;height:11px;color:var(--dsw-alias-label-tertiary)}
.dtree-session-chevron svg{width:11px;height:11px;rotate:-90deg}
.dtree-session-chevron[data-open="true"] svg{rotate:90deg}
@media (prefers-reduced-motion:no-preference){.dtree-session-chevron svg{transition:rotate .16s ease}}
.dtree-session-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dtree-session-count{margin-left:2px;font-size:10px;font-weight:400}
.dtree-session-actions{display:inline-flex;align-items:center;gap:4px;flex:none;margin-left:auto}
.dtree-session-keep{display:inline-flex;align-items:center;justify-content:center;min-block-size:20px;padding:0 8px;border:0;border-radius:5px;background:var(--dsw-alias-state-success-primary);color:var(--dsw-static-neutral-00);font:inherit;font-size:11px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;transition:opacity .12s}
body[data-ds-dark-theme] .dtree-session-keep{color:var(--dsw-static-neutral-900)}
.dtree-session-keep:hover{opacity:.88}
.dtree-session-keep:focus-visible{outline:2px solid var(--dsw-alias-state-success-primary);outline-offset:2px}
.dtree-session-undo{display:inline-flex;align-items:center;justify-content:center;min-block-size:20px;padding:0 7px;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;transition:background-color .12s,color .12s}
.dtree-session-undo:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary)}
.dtree-session-undo:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
dialog.dtree-confirm-dialog .dtree-session-undo{min-block-size:24px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
dialog.dtree-confirm-dialog .dtree-session-undo:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dtree-confirm-danger{display:inline-flex;align-items:center;justify-content:center;min-block-size:24px;padding:0 10px;border:0;border-radius:6px;background:var(--dsw-alias-state-error-primary);color:var(--dsw-static-neutral-00);font:inherit;font-size:12px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;transition:opacity .12s}
.dtree-confirm-danger:hover{opacity:.88}
.dtree-confirm-danger:focus-visible{outline:2px solid var(--dsw-alias-state-error-primary);outline-offset:2px}
dialog.dtree-rollback-dialog .dtree-session-undo{min-block-size:24px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
dialog.dtree-rollback-dialog .dtree-session-undo:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dtree-session-tree{display:flex;flex-direction:column}
.dtree-dialog-header{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
.dtree-dialog-header .dtree-confirm-title{margin:0}
.dtree-dialog-close{display:grid;place-items:center;flex:none;inline-size:24px;block-size:24px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:16px;line-height:1;cursor:pointer;transition:background-color .12s,color .12s}
.dtree-dialog-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dtree-dialog-close:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
[data-chat-flow-kind="user"] [data-message-bubble]{cursor:pointer;transition:box-shadow .12s}
[data-chat-flow-kind="user"] [data-message-bubble]:hover{box-shadow:0 0 0 1px var(--dsw-alias-border-l2)}
[data-chat-flow-kind="user"] [data-message-bubble][data-dtree-editing="true"]{display:none!important}
.dtree-dock-spacer{display:flex;flex-direction:column;gap:4px;width:100%;box-sizing:border-box;margin-top:4px}
.dtree-dock-caption{display:flex;align-items:center;justify-content:flex-start;gap:8px;width:100%;max-width:var(--dsh-composer-card-max-width,912px);margin:0 auto;padding:0 4px;font-size:11px;color:var(--dsw-alias-label-tertiary);box-sizing:border-box}
.dtree-dock-slot{width:100%;min-height:84px;box-sizing:border-box}
[data-composer-seat][data-dtree-composer-docked="true"]{background:transparent!important;pointer-events:none!important}
[data-dtree-dock-hidden="true"]{visibility:hidden!important;pointer-events:none!important}
[data-composer-card="true"][data-dtree-docked="true"]{pointer-events:auto!important;box-shadow:0 0 0 1px var(--dsw-alias-state-business-primary),0 8px 28px color-mix(in srgb,var(--dsw-static-neutral-1000,var(--dsw-alias-label-primary)) 32%,transparent)!important}
.dtree-icon-actions{display:inline-flex;align-items:center;gap:2px;flex:none;width:0;overflow:hidden;opacity:0;margin-left:0}
.dtree-session-row:hover .dtree-icon-actions,.dtree-session-row:focus-within .dtree-icon-actions{width:46px;opacity:1;margin-left:4px}
@media (prefers-reduced-motion:no-preference){.dtree-icon-actions{transition:width .14s ease,opacity .14s ease,margin-left .14s ease}}
.dtree-icon-btn{display:grid;place-items:center;min-inline-size:22px;min-block-size:22px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background-color .12s,color .12s}
.dtree-session-row:hover .dtree-icon-btn,.dtree-session-row:focus-within .dtree-icon-btn{color:var(--dsw-alias-label-secondary)}
.dtree-icon-btn[data-tone="keep"]:hover,.dtree-icon-btn[data-tone="keep"]:focus-visible{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent);color:var(--dsw-alias-state-success-primary);outline:2px solid color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent);outline-offset:-1px}
.dtree-icon-btn[data-tone="undo"]:hover,.dtree-icon-btn[data-tone="undo"]:focus-visible{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent);color:var(--dsw-alias-state-error-primary);outline:2px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);outline-offset:-1px}
dialog.dtree-confirm-dialog{box-sizing:border-box;width:calc(100% - 32px);max-width:340px;margin:auto;padding:16px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 8px 32px color-mix(in srgb,var(--dsw-static-neutral-1000,var(--dsw-alias-label-primary)) 28%,transparent)}
dialog.dtree-confirm-dialog:modal{overscroll-behavior:contain}
dialog.dtree-confirm-dialog::backdrop{overflow:hidden;overscroll-behavior:contain;background:color-mix(in srgb,var(--dsw-static-neutral-1000,var(--dsw-alias-label-primary)) 45%,transparent)}
.dtree-title-line{display:flex;align-items:center;gap:6px;min-width:0}
.dtree-card[data-rolled-back="true"]{opacity:.68}
.dtree-rollback-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:28px;margin-bottom:6px;padding:3px 8px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:11px}
.dtree-rollback-bar-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
dialog.dtree-rollback-dialog{max-width:440px}
.dtree-rollback-note{margin:0 0 8px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.dtree-rollback-warn{margin:0 0 8px;padding:6px 8px;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,var(--dsw-alias-state-business-primary)) 12%,transparent);color:var(--dsw-alias-label-primary);font-size:11px;line-height:16px}
.dtree-rollback-error,.dtree-rollback-blocked{margin:0 0 10px;padding:6px 8px;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary);font-size:11px;line-height:16px;word-break:break-word}
.dtree-rollback-list{list-style:none;margin:0 0 14px;padding:4px 0;max-block-size:220px;overflow-y:auto;border:.5px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-static-neutral-50)}
body[data-ds-dark-theme] .dtree-rollback-list{background:var(--dsw-static-neutral-850)}
.dtree-rollback-item{display:flex;flex-direction:column;gap:2px;padding:6px 10px;border-bottom:.5px solid var(--dsw-alias-border-l1)}
.dtree-rollback-item:last-child{border-bottom:0}
.dtree-rollback-item-main{display:flex;align-items:center;gap:6px;min-width:0}
.dtree-rollback-path{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left;font-size:12px;font-family:var(--ds-font-family-code);color:var(--dsw-alias-label-primary)}
.dtree-rb-badge{flex:none;height:16px;padding:0 5px;border-radius:4px;font-size:10px;line-height:16px;font-weight:500;white-space:nowrap;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover)}
.dtree-rb-badge[data-tone="accepted"]{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent)}
.dtree-rb-badge[data-tone="conflict"]{color:var(--dsw-alias-state-warning-primary,var(--dsw-alias-state-error-primary));background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}
.dtree-rb-badge[data-tone="blocked"]{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent)}
.dtree-rb-badge[data-tone="rewound"]{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-interactive-bg-hover)}
.dtree-rollback-check{display:inline-flex;align-items:center;gap:6px;min-block-size:28px;margin-left:20px;font-size:11px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dtree-rollback-checkbox{inline-size:14px;block-size:14px;margin:0;accent-color:var(--dsw-alias-state-business-primary);cursor:pointer}
.dtree-rollback-checkbox:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dtree-rollback-checkbox:disabled{cursor:not-allowed;opacity:.5}
.dtree-confirm-danger:disabled{cursor:not-allowed;opacity:.45}
.dtree-confirm-title{margin:0 0 6px;font-size:13px;font-weight:600;line-height:20px}
.dtree-confirm-body{margin:0 0 14px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);word-break:break-word}
.dtree-confirm-actions{display:flex;justify-content:flex-end;gap:8px}
@container (width<=420px){.dtree-session-path{display:none}}
@container (width<=320px){.dtree-row{gap:5px;padding-right:6px}.dtree-name{flex:1 1 auto;min-width:44px}.dtree-leaf{min-width:0;overflow:hidden;text-overflow:ellipsis}.dtree-files,.dtree-session-count{display:none}.dtree-meta{gap:4px}.dtree-chip{padding:0 4px;font-size:10px}}
.dtree-tile{box-sizing:border-box;display:grid;place-items:center;flex:none;width:40px;height:40px;border-radius:10px;border:.5px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-static-neutral-00) 50%,transparent)}
body[data-ds-dark-theme] .dtree-tile{background:color-mix(in srgb,var(--dsw-static-neutral-00) 5%,transparent)}
.dtree-titles{display:flex;flex-direction:column;flex:1;min-width:0}
.dtree-title{font-size:13px;font-weight:500;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtree-stat{display:inline-flex;align-items:center;font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.dtree-count{display:inline-flex;gap:5px;font-family:var(--ds-font-family-code);font-variant-numeric:tabular-nums;white-space:nowrap}
.dtree-add{color:var(--dsw-alias-state-success-primary)}
.dtree-del{color:var(--dsw-alias-state-error-primary)}
.dtree-head .dtree-hint{display:none}
.dtree-head:hover .dtree-count,.dtree-head:focus-visible .dtree-count{display:none}
.dtree-head:hover .dtree-stat .dtree-hint,.dtree-head:focus-visible .dtree-stat .dtree-hint{display:inline}
.dtree-tree{border-top:.5px solid var(--dsw-alias-border-l1)}
.dtree-row{position:relative;box-sizing:border-box;display:flex;align-items:center;gap:6px;height:30px;padding:0 8px 0 var(--dtree-indent,10px);cursor:pointer;user-select:none;transition:background-color .12s}
.dtree-row.dtree-dir-row{height:28px}
.dtree-guide{position:absolute;top:0;bottom:0;width:1px;background:var(--dsw-alias-border-l1);pointer-events:none}
.dtree-row.dtree-session-row{height:30px;padding:0 8px 0 var(--dtree-indent,10px);gap:6px}
.dtree-row.dtree-session-row[data-kind="file"] .dtree-name{font-size:12px;font-weight:400;color:var(--dsw-alias-label-primary)}
.dtree-row.dtree-session-row[data-kind="dir"] .dtree-name{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.dtree-row.dtree-session-row .dtree-meta{gap:6px;flex:none}
.dtree-fname{flex:none;color:var(--dsw-alias-label-primary);font-weight:450}
.dtree-fdir{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-left:6px;font-family:var(--ds-font-family-code);font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dtree-diff-bar{display:inline-flex;gap:1px;width:22px;height:3px;border-radius:2px;overflow:hidden;flex:none;background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 90%,transparent)}
.dtree-bar-g{height:100%;background:var(--dsw-alias-state-success-primary)}
.dtree-bar-r{height:100%;background:var(--dsw-alias-state-error-primary)}
.dtree-row:hover,.dtree-row:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
.dtree-row:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
.dtree-chevron{display:grid;place-items:center;flex:none;width:12px;height:12px;color:var(--dsw-alias-label-tertiary)}
.dtree-chevron svg{width:12px;height:12px;transition:transform .12s ease}
.dtree-glyph{display:grid;place-items:center;flex:none;width:16px;height:16px;color:var(--dsw-alias-label-tertiary)}
.dtree-glyph svg{display:block}
.dtree-row[data-kind="dir"]:hover .dtree-glyph,.dtree-row[data-kind="dir"]:focus-visible .dtree-glyph{color:var(--dsw-alias-label-secondary)}
.dtree-row[data-kind="dir"][aria-expanded="true"] .dtree-chevron svg{transform:rotate(90deg)}
.dtree-name{display:flex;align-items:baseline;flex:1;min-width:0;font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden}
.dtree-row[data-kind="dir"] .dtree-name{font-weight:500;color:var(--dsw-alias-label-secondary)}
.dtree-row[data-kind="file"] .dtree-name{color:var(--dsw-alias-label-primary)}
.dtree-anc{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary)}
.dtree-leaf{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dtree-chip{flex:none;margin-left:2px;height:16px;padding:0 5px;border-radius:4px;font-size:10px;line-height:16px;font-weight:500;color:var(--dsw-alias-link);background:color-mix(in srgb,var(--dsw-alias-link) 11%,transparent)}
.dtree-meta{display:inline-flex;align-items:center;gap:10px;flex:none;margin-left:auto;font-family:var(--ds-font-family-code);font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dtree-files{font-family:var(--dsw-font-family)}
.dtree-row .dtree-hint{display:none;font-family:var(--dsw-font-family);font-size:11px}
.dtree-row[data-kind="file"]:not(.dtree-session-row):hover .dtree-hint,.dtree-row[data-kind="file"]:not(.dtree-session-row):focus-visible .dtree-hint{display:inline}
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
@media (pointer:coarse){.dtree-row{height:44px}.dtree-icon-actions{width:auto;opacity:1;margin-left:4px}.dtree-session-keep,.dtree-session-undo,.dtree-confirm-danger{min-block-size:32px}.dtree-icon-btn{min-inline-size:32px;min-block-size:32px}}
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
				"review.sessionTitle": "{count} 个文件待审",
				"review.sessionAria": "当前会话待审文件",
				"review.keep": "保留",
				"review.undo": "撤销",
				"review.created": "新增",
				"review.modified": "修改",
				"review.deleted": "删除",
				"review.keepFile": "保留 {name}",
				"review.undoFile": "撤销 {name}",
				"review.keepDir": "保留目录 {name}（{count} 个文件）",
				"review.undoDir": "撤销目录 {name}（{count} 个文件）",
				"review.confirmTitle": "确认撤销变更",
				"review.confirmFile": "确定撤销“{name}”并恢复到上次保留的版本吗？",
				"review.confirmDir": "确定撤销目录“{name}”下 {count} 个文件并恢复到上次保留的版本吗？",
				"review.confirmSession": "确定撤销当前会话全部 {count} 个未保留更改并恢复到上次保留的版本吗？",
				"review.cancel": "取消",
				"review.confirmAction": "确认撤销",
				"rollback.entry": "回滚到此轮前",
				"rollback.dialogTitle": "从此轮重新开始（第 {turn} 轮）",
				"rollback.close": "关闭并取消",
				"rollback.editAria": "编辑消息并从此处重新开始",
				"rollback.editHint": "Enter 发送 · Shift+Enter 换行 · Esc 取消",
				"rollback.dockHint": "正在编辑第 {turn} 轮消息",
				"rollback.editSend": "发送",
				"rollback.keepAndStart": "不回滚，从这里开始",
				"rollback.revertAndStart": "回滚并从这里开始",
				"rollback.loading": "正在计算回滚计划…",
				"rollback.summary": "将还原第 {turns} 轮涉及的 {count} 个文件变更到第 {targetTurn} 轮开始前的状态。",
				"rollback.contextNote": "同时从当前会话模型上下文移除该轮及之后的对话（原生 fork 保留不变）；文件变更支持一键「撤销回滚」。",
				"rollback.acceptedWarn": "其中 {count} 个文件此前已点过「保留」，默认将一并回滚。",
				"rollback.acceptedBadge": "已保留",
				"rollback.conflictBadge": "手动修改冲突",
				"rollback.blockedBadge": "无法回滚",
				"rollback.overwriteLabel": "覆盖本地手动修改（默认勾选）",
				"rollback.noFileChanges": "没有需要还原的磁盘文件变更，仅回滚会话进度。",
				"rollback.executing": "回滚中…",
				"rollback.confirm": "确认回滚",
				"rollback.failed": "回滚失败，请检查日志。",
				"rollback.rewoundBadge": "已回滚",
				"rollback.undoBar": "已回滚至第 {turn} 轮前",
				"rollback.undoAction": "撤销回滚",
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
				"review.sessionTitle": "{count} files pending",
				"review.sessionAria": "Pending session changes",
				"review.keep": "Keep",
				"review.undo": "Undo",
				"review.created": "Added",
				"review.modified": "Modified",
				"review.deleted": "Deleted",
				"review.keepFile": "Keep {name}",
				"review.undoFile": "Undo {name}",
				"review.keepDir": "Keep folder {name} ({count} files)",
				"review.undoDir": "Undo folder {name} ({count} files)",
				"review.confirmTitle": "Confirm revert",
				"review.confirmFile": "Undo changes to \"{name}\" and restore the last kept version?",
				"review.confirmDir": "Undo all {count} pending files in folder \"{name}\" and restore their last kept versions?",
				"review.confirmSession": "Undo all {count} pending changes in this session and restore their last kept versions?",
				"review.cancel": "Cancel",
				"review.confirmAction": "Revert",
				"rollback.entry": "Rewind before turn",
				"rollback.dialogTitle": "Restart from turn {turn}",
				"rollback.close": "Close and cancel",
				"rollback.editAria": "Edit message and restart from here",
				"rollback.editHint": "Enter to send · Shift+Enter newline · Esc cancel",
				"rollback.dockHint": "Editing turn {turn}",
				"rollback.editSend": "Send",
				"rollback.keepAndStart": "Keep files & restart",
				"rollback.revertAndStart": "Rollback & restart",
				"rollback.loading": "Planning rollback…",
				"rollback.summary": "Restore {count} file changes from turns {turns} back to their state before turn {targetTurn}.",
				"rollback.contextNote": "Also removes this turn and later messages from model context in place (native fork stays intact). File changes can be undone in one click.",
				"rollback.acceptedWarn": "{count} previously kept file(s) will also be reverted by default.",
				"rollback.acceptedBadge": "Kept",
				"rollback.conflictBadge": "Manual edit conflict",
				"rollback.blockedBadge": "Blocked",
				"rollback.overwriteLabel": "Overwrite local manual edits (checked by default)",
				"rollback.noFileChanges": "No disk file changes to restore; only turn progress will rewind.",
				"rollback.executing": "Rewinding…",
				"rollback.confirm": "Confirm rewind",
				"rollback.failed": "Rollback failed.",
				"rollback.rewoundBadge": "Rewound",
				"rollback.undoBar": "Rewound before turn {turn}",
				"rollback.undoAction": "Undo rewind",
			},
		};

		//#endregion

		//#region 挂载

		let styleInstalled = false;

		/** 注入或热更新面板样式（含隐藏内置卡片的规则）。 */
		function installStyle() {
			if (typeof document === "undefined") return;
			const id = "dsh-delivery-tree/client.css";
			const existing = document.querySelector(`style[data-plugin-css="${id}"]`);
			if (existing !== null) {
				existing.textContent = CSS;
				styleInstalled = true;
				return;
			}
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-delivery-tree";
			tag.dataset.pluginCss = id;
			tag.textContent = CSS;
			document.head.appendChild(tag);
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
				const g = hostGlobal();
				g.__DSH_DELIVERY_TREE_ACTIVE__ = true;
				const ownTurnChangesUi = !getTurnChangesUi(ctx) ? createTurnChangesUiService(ctx) : null;
				if (ownTurnChangesUi) {
					g.__DSH_TURN_CHANGES_UI__ = ownTurnChangesUi;
					ctx.reflect?.provide?.("turnChangesUi", ownTurnChangesUi);
				}
				if (typeof ctx.effect === "function") {
					ctx.effect(() => () => {
						delete g.__DSH_DELIVERY_TREE_ACTIVE__;
						if (ownTurnChangesUi) {
							ownTurnChangesUi.dispose();
							if (g.__DSH_TURN_CHANGES_UI__ === ownTurnChangesUi) delete g.__DSH_TURN_CHANGES_UI__;
						}
					}, "dsh-delivery-tree: active-flag");
				}
				slots.inject(TAIL_SLOT, () =>
					slots.register(
						{
							name: TAIL_SLOT,
							id: ENTRY_ID,
							order: -1,
							locale: NS,
							inject: (sessionId) => ({ sessionId }),
							registrant: "dsh-delivery-tree",
						},
						(props) => jsx(DeliveryTreeTail, { ...props, ctx }),
					),
				);
				slots.inject(SESSION_DOCK_SLOT, () =>
					slots.register(
						{
							name: SESSION_DOCK_SLOT,
							id: SESSION_ENTRY_ID,
							order: 5,
							locale: NS,
							inject: (sessionId) => ({ sessionId }),
							registrant: "dsh-delivery-tree",
						},
						(props) => jsx(SessionReviewTree, { ...props, ctx }),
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
		exports.buildResolutionMap = buildResolutionMap;
		exports.collectPendingFiles = collectPendingFiles;
		exports.sessionPendingEntries = sessionPendingEntries;
		exports.countLineDiffText = countLineDiffText;
		exports.renderActionIcon = renderActionIcon;
		exports.mergeSummaryWithTurnChanges = mergeSummaryWithTurnChanges;
		exports.DeliveryTreeTail = DeliveryTreeTail;
		exports.SessionReviewTree = SessionReviewTree;
		exports.ChangedTreeCard = ChangedTreeCard;
		exports.CheckpointRollbackDialog = CheckpointRollbackDialog;
		exports.refillComposerPrompt = refillComposerPrompt;
		exports.createTurnChangesUiService = createTurnChangesUiService;
		exports.BUDGET_ROWS = BUDGET_ROWS;
		exports.AUTO_OPEN_MAX = AUTO_OPEN_MAX;
		exports.__resetCaches = __resetCaches;
		return module.exports;
	},
});












