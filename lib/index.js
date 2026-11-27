/**
 * dsh-delivery-tree — Host 半（占位）
 *
 * 本插件是纯浏览器 UI：目录树渲染、开合、键盘、交付卡片都在 `./client`。
 * 数据全部来自内置 `@deepseek-ai/dsh-client-ui-deliverables` 已经注册的
 * 凭据化路由与 turn data，因此 Host 侧不需要任何路由、工具或系统提示段。
 *
 * 这个文件存在的意义只是让 cordis 行有一个可解析的 `.` 入口——profile 的
 * 一行插件必须能 `import()` 到一个模块。它不注册任何内容，也就不影响
 * Agent、模型上下文或 KV cache。
 *
 * @module dsh-delivery-tree
 */

/** Cordis 插件名（与 cordis.patch.yml 的 row id 无关，用于冲突报告）。 */
const name = 'delivery-tree';

/** 没有要等待的 Host 服务。 */
const inject = [];

/**
 * Host 半挂载点：刻意留空。
 * @param _ctx - Host 插件上下文（未使用）。
 */
function apply(_ctx) {
  // 纯 Client 插件：Host 侧无事可做。
}

export { apply, inject, name };
