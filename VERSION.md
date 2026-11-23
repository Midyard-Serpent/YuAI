# YuAI 开源版 0.1.2

- 构建日期：2026-11-23
- 代码快照：由 tools/export-release.js 从主开发仓导出（引擎与主开发逐字节同源，资产为占位）
- 版本真源：`app/package.json` 的 `version` 字段（由 `tools/` 下的产线脚本注入）

## 本版变更

- 引擎：策划 → 大纲 → 逐章 → 多维自检四阶流水线，与主开发同源
- 资产：profile / patches / 语料全部为通用占位，真实资产不随仓库分发
- 外挂：需要真实语料画像时，将 YuAE-Profile-Addon 放入仓库根目录并运行 inject.bat
- README 克隆地址、package.json description 由脚本注入，不再手工维护

## 已知限制

- 默认 profile 为空索引，未注入外挂时出稿质量仅用于流程验证
- 外挂注入脚本当前为覆盖式，暂未提供卸载/回滚
