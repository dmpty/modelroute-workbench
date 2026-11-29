<p align="center"><img src="https://raw.githubusercontent.com/dmpty/modelroute-workbench/refs/heads/main/logo.png" alt="Logo"></p>

# ModelRoute Workbench

ModelRoute Workbench 是一个本地多模型路由工作台。你可以在同一个对话中把代码、文件和素材任务交给适合的模型，并在浏览器里查看进度和结果。

## 功能

- **按任务路由模型**。Master 保持每个对话的模型和原生会话。Router 根据自然语言规则为每项任务选择 Worker，无法匹配时使用默认 Worker。
- **接入多种模型**。支持 Pi 的原生和自定义提供商、Devin ACP，以及受信任的 Node.js 脚本 Worker。内置火山方舟 Seedream 图片生成和 Seedance 视频生成扩展。
- **协调任务和审批**。独立任务可并行执行，有依赖的任务按顺序执行，写入路径重叠的任务排队。任务面板显示进度、工具活动、待审批操作和生成的文件。
- **管理本地项目与会话**。按项目目录组织对话，支持上传附件、渲染 Markdown 和预览生成的素材。项目和对话可移入回收站并恢复。
- **查看项目资源**。在 **资源** 页查看 Pi 和 Devin 按当前项目发现的 Skills 和 MCP 配置，以及各角色的使用范围。

## 启动

需要 Node.js 22.19 或更新版本。

```powershell
npm ci
npm run build
npm start
```

构建并启动后，在浏览器中打开 [本地工作台](http://127.0.0.1:4317)。

通过 `npm pack` 构建本地安装包。使用 `npm install --global <包文件路径>` 安装后运行 `modelroute-workbench`。

| 环境变量 | 用途 |
| --- | --- |
| `MODELROUTE_WORKBENCH_PORT` | 本机监听端口，默认 `4317`。 |
| `MODELROUTE_WORKBENCH_DATA_DIR` | 工作台 SQLite、配置和附件目录，默认 `~/.modelroute-workbench`。 |
| `MODELROUTE_WORKBENCH_DEVIN_BIN` | 从官方渠道安装的 Devin CLI 可执行文件路径。默认查找系统 PATH 和 Windows 官方安装位置。 |
| `PI_CODING_AGENT_DIR` | Pi 原生凭证和配置目录，默认 `~/.pi/agent`。 |
| `ARK_API_KEY` | 火山方舟凭证。也可以在模型管理页面配置。 |
| `ARK_SEEDREAM_MODEL`、`ARK_SEEDANCE_MODEL` | 火山方舟模型或推理接入点 ID。也可以在界面中配置。 |

从旧版升级时，请将启动脚本改用 `modelroute-workbench` 命令和表中的新变量。工作台不会移动现有数据；如需继续使用原有会话、配置和附件，启动前将 `MODELROUTE_WORKBENCH_DATA_DIR` 指向旧版实际使用的数据目录。

## 使用

1. 在 **模型** 中选择 Pi 提供商并配置 API Key 或使用 Pi OAuth。兼容接口可通过 **添加或更新自定义提供商** 接入。可填写 API Key，也可用 `$变量名` 引用环境变量。使用火山方舟文本模型时，可填入方舟接口，再输入自己的模型或推理接入点 ID。
2. 使用 Devin 时，先从官方渠道安装 CLI。在 **模型** 中完成浏览器登录并同步实际可用模型。也可以在终端运行 `devin auth login`，再回到工作台同步。账号负责模型可用性及计费。[Devin CLI 官方安装文档](https://docs.devin.ai/cli/index)
3. 在 **路由** 中配置主对话、路由判断和默认执行模型，按需添加自然语言规则。修改主对话模型用于新会话。已创建会话继续使用原 Master。
4. 添加一个本地项目目录并新建对话。右侧显示分配结果、工具活动、审批、修改的文件和生成的素材。窄屏可通过 **显示任务** 打开任务面板。
5. 执行期间可以取消单个任务或停止当前对话。取消会停止后续依赖和等待中的操作。已落盘的文件可能保留，页面会展示已观测到的变更。
6. 通过侧边栏行尾的删除按钮移除项目或对话。删除项目会将其所有对话移入 **回收站**。恢复项目时会带回随项目删除的对话，先前单独删除的对话可再单独恢复。

路由页的模型选择可以按名称、提供商或模型 ID 搜索，选项按模型名称排序。选择支持思考的模型后，可为各角色和任务规则设置思考强度。每个新对话保存创建时的 Master 模型和档位。选择「沿用原生设置」时，由运行时使用新会话的默认值或已恢复会话的当前值。

在 **模型** 中可停用单个模型，将它从新的选择中隐藏。已保存的路由和会话仍可使用可用的模型。Devin ACP 的 Fusion 预设默认隐藏，可从账号支持的主模型和副手中选一个组合，取名后加入模型列表。[Devin Fusion](https://docs.devin.ai/cli/fusion)

主对话回复和任务结果支持 Markdown，任务产出的图片可在回复里预览。主模型给出的思考和工具调用在各条回复上方折叠显示。任务面板显示 Worker 的运行状态、阶段和结果。

在发送框为本轮选择权限。对话会记住上一次发送用的档位。Master 分发出去的 Worker 会继承该档位。

| 档位 | 行为 |
| --- | --- |
| 请求批准 | Pi 和 Devin 的文件写入与命令可在工作台审批。 |
| 帮我批准 | Devin 使用 Smart。Pi 会自动批准明确范围内的编辑，命令仍可在工作台审批。 |
| 完整权限 | Devin 会话自动切到 Bypass，Pi 的工具无需工作台逐条批准。Devin 仍执行组织权限规则。 |

Pi 通过原生配置管理提供商及凭证。可以用 Pi 的命令行安装自己信任的 Pi 软件包，Pi Worker 会按原生规则加载已配置的扩展。工作台自带 Master 分发和 Worker 审批扩展。Devin Worker 通过 ACP 使用 Devin 自己的工具、Skill、MCP 和权限机制。[Pi 配置与扩展文档](https://docs.pi.dev/latest/packages) · [Devin 权限文档](https://docs.devin.ai/cli/reference/permissions)

Pi 和 Devin ACP 的 Master 与 Worker 使用所选项目作为工作目录，由各自的运行时加载 `AGENTS.md`。Router 在独立目录里读取任务文本和路由规则。**资源** 页按当前项目查看 Pi 和 Devin 各自发现的 Skills 与 MCP 配置，以及各角色的使用范围。[Pi 配置文档](https://docs.pi.dev/latest/configuration) · [Devin 项目规则](https://docs.devin.ai/cli/extensibility/rules)

## Node.js 脚本扩展

扩展是一个包含 `manifest.json` 与 Node.js 脚本的本地目录。在模型管理中选择 **加载本地扩展**，输入该目录的绝对路径并确认信任。脚本以桌面用户的权限执行。

```json
{
  "id": "my-media",
  "name": "我的媒体扩展",
  "entry": "worker.mjs",
  "credentials": [
    { "name": "API_KEY", "label": "服务 API Key", "env": "MY_MEDIA_API_KEY", "required": true }
  ],
  "models": [
    {
      "id": "generator",
      "label": "素材生成器",
      "description": "生成项目素材",
      "modelEnv": "MY_MEDIA_MODEL",
      "defaults": { "format": "png" }
    }
  ]
}
```

脚本默认导出异步函数，接收这些字段。

| 字段 | 含义 |
| --- | --- |
| `taskId`、`modelId`、`remoteModel` | 任务 ID、声明中的模型 ID、远端模型或接入点 ID。 |
| `approvalMode` | 本轮的权限档位，可取 `ask`、`assist` 或 `full`。 |
| `prompt`、`projectDir` | 包含项目指令的任务提示词和项目的绝对目录。 |
| `taskPrompt`、`projectInstructions` | 原始任务文本和项目根目录的指令。根目录没有可用的 `AGENTS.md` 或扩展选择跳过时，`projectInstructions` 为 `undefined`。 |
| `attachments` | Master 明确分配的附件，包含 `id`、`name`、`mimeType`、`size` 和本地临时数据路径 `path`。 |
| `parameters` | 扩展默认参数、任务参数及 `dependencyResults`。 |
| `getCredential(name)` | 读取本扩展声明的凭证。 |
| `progress(message, percent?)` | 上报任务阶段文字。旧扩展的可选百分比参数仍受支持。 |
| `signal` | 传给 `fetch` 等异步操作的取消信号。 |

```js
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export default async function run(context) {
  const path = '.modelroute-workbench-artifacts/' + context.taskId + '/note.txt';
  const target = join(context.projectDir, path);
  context.progress('正在保存文本', 40);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, context.prompt, { signal: context.signal, flag: 'wx' });
  return {
    status: 'succeeded',
    summary: '已保存文本。',
    files: [path],
    artifacts: [{ path, name: 'note.txt' }],
  };
}
```

状态可以是 `succeeded`、`failed` 或 `cancelled`。失败可补充 `error`。文件和素材路径限定在项目内。内置 Ark 扩展支持图片和视频参考输入，使用任务独占的 `.modelroute-workbench-artifacts/<任务 ID>/` 存放素材。Seedance 取消会结束本地轮询，并尝试通过方舟接口取消远端排队任务。[Seedream API](https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh) · [Seedance API](https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh)

扩展默认读取项目根目录的 `AGENTS.md`，并兼容其他大小写拼写。文件上限 64 KiB，使用 UTF-8。Seedream 和 Seedance 已在脚本中跳过项目指令，只收到原始提示词。Suno 等模型的扩展可以使用同一入口设置。

```js
export const loadProjectInstructions = false;
```

CommonJS 入口可以在设置执行函数后使用 `module.exports.loadProjectInstructions = false`。

## 未来实现

- 支持更多实现 ACP（Agent Client Protocol）的 Agent。
