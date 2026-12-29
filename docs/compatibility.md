# 两边都更新也能继续用：兼容策略

原则：插件和桥之间只靠一份稳定契约说话，不靠任何一边的内部实现。

## 契约（版本化）
- `GET /magpie/health` 回 `{app:"diehao", kind:"magpie-bridge", apiVersion:1, version, capabilities:{assemble,groups,segments}, queue, accounts, groups}`。插件忽略不认识的字段；`apiVersion` 只增不改旧字段含义，新功能走 `capabilities` 标志，旧插件遇到新桥照常工作，新插件遇到旧桥按能力缺失降级（如无 assemble 就返回分段清单）。
- 配对文件 `magpie-bridge.json` 带 `schema:1`，字段只增不删；插件读不到就退回端口探测，再退回手动填写，三级降级。
- 视频接口同时支持 `POST /v1/videos` 与 `/v1/videos/generations`，插件收到 404 自动换另一条并记住，桥改路径也不断。
- 模型列表读不到时插件保留种子模型 `muse-video`，magpie 里模型不会消失。

## magpie 更新时
- 插件用 OpenCode v1 稳定形状（config/auth/provider.models），magpie 专有钩子（usage 按钮、load/tag）全部先查能力标志（`magpie.cardActions` 等）再用，旧版 magpie 自动降级、新版 magpie 不改形状就能跑。
- 插件放主人自己的 GitHub 仓库并打 `magpie-plugin` topic，magpie 发现页能看到、也能开自动更新；主人想稳就关自动更新或钉版本，插件本身不强制升级。

## 叠号更新时
- 桥是独立模块 `magpie_bridge.rs`，对原版代码的侵入只保留几处小挂钩（模块注册、设置字段、命令注册、设置页区块），并保存为可重放的补丁脚本：上游发新版时拉新源码、重放补丁、重新构建便携版，主人原版安装始终不动。
- 号池勾选、单段秒数、桥开关/token 存桥自己的配置文件，不改叠号账号数据结构；上游改 accounts.json 结构也不会丢号池设置，旧数据缺字段用 serde default 兼容。
- 便携版与原版共用数据目录：上游更新原版后，便携版仍读同一份账号数据；若上游大改数据格式，先更新便携版再打开，避免旧便携版写坏新格式（设置页显示桥与叠号版本供核对）。

## 持续优化与回归门槛
- 每次改插件或桥，先跑契约测试（`npm test`）：含未来版桥（apiVersion 2+未知字段）仍可识别、配对文件、切段拼接、账号/分组选择。测试不过不打包。
- 上游（magpie/叠号）发新版后：先对新版跑契约测试与 mock 端到端，再给主人新便携版/插件；主人侧永远是换文件夹或更新插件，不重配账号。
- 优化优先级：主人操作步数最少 > 失败提示说人话 > 长视频协调质量 > 速度。任何优化不得增加主人手动步骤。
