# 实施决定与验收

依据 [需求文档](../pi-devin-router-requirements-v2.md)。用户授权在本次执行中按规则自行确认必要事项。

## 需求确认

| 事项 | 决定 | 原因 |
| --- | --- | --- |
| Master、Router 和 Worker 的边界 | Master 固定在同一提供商和模型，Router 按任务启动短期会话，Worker 按选中模型执行。 | 保持会话连续且支持单次对话中反复分发。 |
| 并行与文件冲突 | Master 可声明相对项目的写入路径。空数组声明只读，省略声明时独占项目。重叠的文件或目录串行，同一项目的多个主会话共用写入锁。 | 缺少声明时无法可靠判断并行写入。 |
| 命令与写入范围 | Pi 限制窄范围任务的写入工具，Shell 和副作用不明确的操作使用项目独占任务。Devin 使用原生普通权限模式，工作台校验 ACP 审批请求给出的文件目标。受信任脚本和社区扩展按其声明及约定执行。 | 普通 Shell 命令的实际副作用无法仅凭参数确定。 |
| 任务依赖与失败 | 批次提交前验证唯一任务键、依赖引用和环。依赖成功后才执行任务，失败时跳过其下游。 | 让独立任务继续完成并提供可理解的失败结果。 |
| 取消与恢复 | 取消信号传递到当前分发、Router 和 Worker。保存原生会话引用，用户可重开主会话，Master 可要求恢复同模型的上一 Worker。进程重启时把中断的运行标为失败。 | 维护原生上下文，防止重启后重放已部分修改文件的任务。 |
| 本地项目和附件 | 提供目录浏览、路径输入、附件上传和项目文件下载。只有显式选为附件的内容才传给对应执行任务。单文件上限 18 MiB，单次提交总上限 22 MiB。 | 浏览器的目录输入缺少可用于后端执行的绝对路径。附件经过 Base64 编码后还需满足 ACP 的 32 MiB 消息上限。 |
| 权限审批 | 在 WebUI 转发 Devin 原生 ACP 审批和 Pi 扩展审批。选中的项目和显式加载的脚本扩展由本机用户信任。 | 支持批准、拒绝和等待任务期间取消。 |
| 凭证 | 使用 Devin 原生登录、Pi 原生 AuthStorage 与 Provider 配置。脚本凭证从应用私有文件或环境变量读取，通过子进程 IPC 传给对应扩展。 | 避免创建平行的 Devin 或 Pi 凭证体系，也避免在命令行或网页响应中传递凭证值。 |
| 应用安装 | 本地 Git 仓库及 npm 包，默认监听 `127.0.0.1:4317`。Node 最低版本跟随 Pi，验收使用便携 Node 24。 | 同目录包含网页、后端和内置扩展。 |
| 未指定的扩展和发布选项 | 依需求内置 Ark 两种 Worker，并支持显式信任本地脚本以及复用 Pi 已安装包。省略未指定的社区包、Docker 和远程发布。 | 它们是可选项，核心流程不依赖它们。 |

## 依赖确认

Vue、Vite、TypeScript、Tailwind、Fastify、Pi 和 ACP 官方 SDK 为原需求指定。Node 的 `node:sqlite`、`fetch`、`child_process` 和 `fs` 分别承担数据库、HTTP、进程及文件操作。任务图、写入锁、MCP stdio 工具桥接、输入校验及静态文件服务在项目内实现。

| 额外直接依赖 | 理由 | 2026-11-28 核验 |
| --- | --- | --- |
| `ws` | WebSocket 服务端协议和连接管理。 | 22,837 Star，最近提交 11 月 27 日。[项目仓库](https://github.com/websockets/ws) |
| `typebox` | 使用 Pi 相同版本的 TypeBox 定义任务分发的工具参数。 | 7,040 Star，最近提交 11 月 16 日。[项目仓库](https://github.com/sinclairzx81/typebox) |
| `@tailwindcss/vite` | Tailwind 官方 Vite 构建集成。 | 98,874 Star，最近提交 11 月 25 日。[项目仓库](https://github.com/tailwindlabs/tailwindcss) |
| `@types/node`、`@types/ws` | 构建时提供 TypeScript 类型声明。 | 51,494 Star，最近提交 11 月 27 日。[项目仓库](https://github.com/DefinitelyTyped/DefinitelyTyped) |

`@vitejs/plugin-vue` 在核验时有 692 Star。Vue 组件使用 TypeScript 和 Vue 模板编译器，由 Vite 直接打包。ACP TypeScript SDK 属于需求指定的官方依赖，核验时有 273 Star。[Vue 插件仓库](https://github.com/vitejs/vite-plugin-vue) · [ACP SDK 仓库](https://github.com/agentclientprotocol/typescript-sdk)

## 实施顺序

1. 检查官方 Devin CLI 的无登录 ACP 握手与账号状态，并准备 Master 工具协议和并发的验收用例。
2. 实现任务校验、调度、会话数据和审批，并完成 Pi RPC 扩展及 Devin ACP/MCP 对接。
3. 实现模型设置、脚本扩展和 Ark 参考接入，完成本地 API 及 WebSocket。
4. 实现 WebUI，验证项目、会话、配置、任务、审批及取消。
5. 构建、打包并检查已登录服务可达到的真实验收范围。

## 验收结果

| 范围 | 结果 |
| --- | --- |
| Windows 本地服务和界面 | 使用 Node 24 启动，通过浏览器核对项目目录浏览和添加、路由角色、Pi 提供商、Devin 状态及脚本扩展。 |
| Pi 原生主流程 | 本地模型测试服务覆盖 RPC 分发、非法路由结果回退、Worker 文件写入审批、WebSocket 更新、素材下载、凭证脱敏和重启后恢复 Master 原生上下文。方舟文本模型实测完成 Master 分发、Router 选择、Worker 结果及 Master 回复。 |
| 并发与取消 | 测试覆盖独立任务并行、跨对话的重叠写入互斥、依赖失败后的跳过，以及取消后等待执行进程退出才释放锁。 |
| 脚本扩展 | Seedream 真实生成并保存 PNG。Seedance 真实任务进入执行状态并成功生成 MP4。首次本地验收在任务仍运行时到达 150 秒测试时限，随后查询同一个远端任务并下载产物。另有自动化测试覆盖 Seedance 提交、轮询、保存和媒体下载时的凭证隔离。 |
| ACP 和 MCP | 校验官方 Devin CLI Windows 包的 SHA-256，使用 3000.15.14 完成 ACP v1 握手并并行创建两个独立会话。CLI 声明支持 `session/load`。MCP stdio 的工具发现、参数转发和结果返回通过本地协议测试。 |
| Devin 账号验收 | 本机 CLI 为未登录状态。账号实际模型列表、Devin 调用 MCP 的真实回合、SWE 免费资格、登录后的并发推理及 ChatGPT 订阅计费仍需登录实测。 |

Windows 上测试还发现两处兼容性问题。项目路径需要先转成长路径再计算相对路径，脚本子进程通过 `exit` 判定结束以避免 IPC 同时断开后等不到 `close`。Pi 1.7 的 Provider 配置用 `$变量名` 表示环境变量；方舟文本实测使用了该原生格式。
