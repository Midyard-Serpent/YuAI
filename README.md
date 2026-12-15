# YuAI

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-green.svg)](https://nodejs.org/)
[![Zero Runtime Deps](https://img.shields.io/badge/Backend_Deps-Zero-brightgreen.svg)](#)

**YuAI** 是一个以 **Gemini 原生协议优先**、基于 **作者语料包（Author Packs）** 驱动的长篇连续小说创作引擎与流式工作台。

系统采用 **Open-Core（开源内核）** 架构，Node.js 后端**零第三方运行依赖**，内置编译好的 Vue 3 + Tailwind CSS 单页工作台，支持 Windows 双击开箱即用。

---

## 核心特性

### 1. Gemini 原生 `/v1beta` 优先与模型工程护栏
- **原生双栈传输**：默认采用 `gemini-native`（`/v1beta`，传入裸域名自动补全 `/v1beta`），精确采集 `thoughtTokens`、`cachedTokens`、`ttftMs`（首字延迟）与 `finishReason`，同时兼容 OpenAI `/v1` 接口。
- **流量分流与独立端点**：区分正文流量（`prose`）与辅助流量（`aux`：策划 / 大纲 / 记忆），支持为辅助流量配置独立协议、端点与内存态 API Key。
- **模型参数护栏与抗截断续写**：自动校正各档模型合法的 `thinkingLevel` 与输出上限；支持流式断流抢救与 HTTP 200 `MAX_TOKENS` 残章自动续写，不丢失已落盘章节。

### 2. 按次 / 按量双计费上传优化（`billingMode`）
- **按次计数优化（`per-request`）**：面向按请求次数计费的端点，充分发挥 Gemini 长上下文、大输出与深度思考能力：
  - **一体化蓝图**：1 次请求产出 `plan + outline + initialMemory + arcBatches`；
  - **整篇直灌 + 全量前文**：按选题相关度与容量档位（`compact` / `standard` / `deep`）装入完整参考原著与本书全部已写前文，遇网关 `413` 自动降档重试；
  - **按幕连写 & 流中即时落盘**：2~4 章打包连写，流式捕获 `</chapter>` 即刻写盘入库，结尾内联 `<state_patch>` 省去独立记忆请求，测连通常走零计数 `GET /models`。
- **按量计数优化（`per-token`）**：面向按 Token 计费的官方/中转端点：
  - 支持原生 `/v1beta/cachedContents` 显式 Prefix Cache（不支持的端点自动无感降级直传）；
  - 收紧动态检索截断、在场角色紧凑记忆与分级思考预算；
  - **局部段落润色（Span Polish）**：仅上传命中套话或元词汇的段落及相邻语境，零命中时自动跳过（0 请求）。

### 3. 三级叙事目录树检索与事务级章节记忆
- **三级目录树索引**：自动清洗语料噪声与前言，构建「系列 → 作品 → 场景」索引；支持 BM25F、别名展开、防剧透时间锁（`maxOrder`）与检索盲区分布提示。
- **事务级记忆账本**：原子落盘、章节级记忆检查点精准回滚、支持在界面手动锁定条目（`locked`）防止自动覆写，以及多版本 Swipe 历史回退。
- **无硬编码质量诊断**：自动检测自定义套话表、高频起手式、标点收尾与创作元词汇泄露。

### 4. 一体化创作工作台与生态兼容
- **SillyTavern 社区预设直通**：支持 CLI 与网页端一键导入 ST 预设 JSON，自动清洗宏与展示类正则并挂载完整五阶段执行骨架。
- **快捷档位与遥测观测**：支持无密钥档位快照、无密钥配置 JSON 导入导出（API Key 永不写入配置文件或浏览器存储），以及含 TTFT / 缓存命中 / 思考占比的实时遥测面板。
- **四套内置界面皮肤**：`Original (纯净)`、`Latte (拿铁)`、`Abyss (深渊)` 与 **`🎄 Noel (冬夜圣诞)`**。

---

## 快速开始

### 环境要求
- [Node.js](https://nodejs.org/) `>= 20`（后端零 `npm install` 依赖）

### 1. 获取并启动工作台（推荐）
```bash
git clone https://github.com/Midyard-Serpent/YuAI.git
cd YuAI
```

- **Windows 用户**：直接双击根目录的 **`启动YuAI.bat`**，按交互式前置菜单配置端口、协议、模型与 API Key 后自动打开浏览器。
- **命令行启动**：
  ```bash
  # 打开交互式前置配置与启动器
  npm run launch

  # 跳过菜单直接以离线 Mock 模式试跑工作台
  node bin/yuai.js serve --mock
  ```
  默认访问地址：`http://127.0.0.1:43230`（端口冲突时前置启动器会自动顺延探测）。

### 2. 命令行创作与维护 (CLI)
```bash
# 运行全部单元与 HTTP 集成测试
npm test

# 构建示例作者包索引
node bin/yuai.js build-pack --pack demo

# 树检索与盲区分布检查
node bin/yuai.js search --pack demo --query "灯塔" --mode diversity

# 离线 Mock 全流程生成
node bin/yuai.js generate --pack demo --mock --topic "雾夜灯塔守望者"

# 使用按次优化模式在线生成（需先在环境变量设置 GEMINI_API_KEY）
node bin/yuai.js generate --pack demo --billing-mode per-request --upload-budget standard --topic "雾夜灯塔守望者"

# 导入外部 SillyTavern 预设 JSON
node bin/yuai.js import-preset path/to/preset.json --out presets/imported.json

# 将任意本地作者包打成单文件自解压 .bat 与便携 .zip 安装包
node scripts/pack-author-addon.js --pack <your-pack>

# 一键打包干净的开源分发压缩包
npm run pack:release
```

### 3. 前端二次开发（可选）
工作台编译产物已内置在 `web/dist/`。如需修改 Vue 3 界面源码：
```bash
cd web-src
npm install
npm run build
```

---

## 目录结构

```text
├── bin/                         # CLI 入口 (yuai.js)、交互式前置启动器 (launcher.js)
├── src/
│   ├── config.js                # 配置加载、无密钥档位快照与导入导出
│   ├── transport/               # Gemini 原生 / OpenAI 双栈、显式缓存、参数护栏与遥测
│   ├── corpus/                  # 语料清洗、三级叙事树构建、BM25F 与整篇选编
│   ├── prompt/                  # 缓存优先 Prompt 编译器、ST 预设导入器、流式拆章解析
│   ├── memory/                  # 事务持久化、章节检查点回滚、Swipe 归档
│   ├── engine/                  # 编排器（逐章 / 蓝图 / 按幕连写 / 局部润色）与质量诊断
│   ├── launcher/                # 端口探测、模型拉取与启动体检
│   └── server/                  # 零依赖 HTTP + SSE 流式服务与静态托管
├── presets/                     # 内置原生小说创作预设 (gemini-fiction-v2.json)
├── packs/demo/                  # 开箱可用的开源示例作者包
├── web/dist/                    # 预编译生产前端静态资源
├── web-src/                     # Vue 3 + Tailwind CSS v4 前端源码
├── scripts/
│   ├── pack-release.js          # 零依赖开源版 / 自包含全量版打包脚本
│   └── pack-author-addon.js     # 通用便携作者包打包与自解压 .bat/.zip 生成脚本
├── tests/                       # 单元测试与 HTTP 集成测试
└── 启动YuAI.bat                 # Windows 一键启动脚本 (UTF-8 + CRLF)
```

---

## 自定义作者包 (Author Packs)

YuAI 采用 **Open-Core** 架构：
- 公开仓库仅内置通用引擎与可运行的原创示例包 `packs/demo/`。
- 你可以在 `packs/<your-pack>/` 下按 `pack.json`、`worldbook.json`、`anti-slop.json` 与 `corpus/` 的格式挂载自定义语料，运行 `node bin/yuai.js build-pack --pack <your-pack>` 即可建索引并在工作台切换使用。
- 需要分发自定义作者包给其他环境时，可运行 `node scripts/pack-author-addon.js --pack <your-pack>` 一键生成单文件自解压 `安装作者包-<packId>.bat` 与便携 `.zip` 安装包（自动收敛语料路径、备份旧包并保留本机现有设置）。
- 私有作者包、本地密钥（`.env.local`）、本地配置（`config.local.json`）及生成作品（`works/`）均已通过 `.gitignore` 默认隔离，不会随 Git 提交泄漏。

---

## 开源协议与声明

- 本项目遵循 [MIT 开源协议](LICENSE)。
- 本仓库不包含任何第三方受版权保护的专有文学语料，亦不内置任何 API 密钥或绕过模型安全审查的脚本；用户在使用本项目处理自定义语料与生成内容时，应遵守相关法律法规与模型服务条款。
