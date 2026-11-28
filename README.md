# Pi 开发工作台

本地 WebUI 将对话、任务级模型路由、并行执行和文件结果放在同一个工作区。Master 在每个对话中保持提供商、模型和原生会话。Router 为每个任务独立选择 Worker。Worker 可以使用 Pi 原生 Agent、Devin ACP 或受信任的 Node.js 脚本。

## 启动

使用 Node.js 22.19 或更新版本，推荐 Node.js 24 LTS。

```powershell
npm ci
npm run build
npm start
```

打开 [本地工作台](http://127.0.0.1:4317)。本机 Node 版本较旧时，可以在工作目录使用便携 Node 24 启动已构建的应用。

```powershell
npx --yes --package=node@24 -c "node dist/server/main.js"
```

通过 `npm pack` 构建本地安装包。使用 `npm install --global <包文件路径>` 安装后运行 `pi-devin`。

| 环境变量 | 用途 |
| --- | --- |
| `PI_DEVIN_PORT` | 本机监听端口，默认 `4317`。 |
| `PI_DEVIN_DATA_DIR` | 工作台 SQLite、配置和附件目录，默认 `~/.pi-devin`。 |
| `PI_DEVIN_DEVIN_BIN` | 从官方渠道安装的 Devin CLI 可执行文件路径。默认查找系统 PATH 和 Windows 官方安装位置。 |
| `PI_CODING_AGENT_DIR` | Pi 原生凭证和配置目录，默认 `~/.pi/agent`。 |
| `ARK_API_KEY` | 火山方舟凭证。也可以在模型管理页面配置。 |
| `ARK_SEEDREAM_MODEL`、`ARK_SEEDANCE_MODEL` | 火山方舟模型或推理接入点 ID。也可以在界面中配置。 |

## 使用

1. 在 **模型** 中选择 Pi 提供商并配置 API Key 或使用 Pi OAuth。兼容接口可通过 **添加或更新自定义提供商** 接入。可填写 API Key，也可用 `$变量名` 引用环境变量。使用火山方舟文本模型时，可填入方舟接口，再输入自己的模型或推理接入点 ID。
2. 使用 Devin 时，先从官方渠道安装 CLI。在 **模型** 中完成浏览器登录并同步实际可用模型。也可以在终端运行 `devin auth login`，再回到工作台同步。账号负责模型可用性及计费。[Devin CLI 官方安装文档](https://docs.devin.ai/cli/index)
3. 在 **路由** 中配置主对话、路由判断和默认执行模型，按需添加自然语言规则。修改主对话模型用于新会话。已创建会话继续使用原 Master。
4. 添加一个本地项目目录并新建对话。右侧显示分配结果、工具活动、审批、修改的文件和生成的素材。窄屏可通过 **显示任务** 打开任务面板。
5. 执行期间可以取消单个任务或停止当前对话。取消会停止后续依赖和等待中的操作。已落盘的文件可能保留，页面会展示已观测到的变更。

路由页的模型选择可以按名称、提供商或模型 ID 搜索，选项按模型名称排序。主对话回复和任务结果支持 Markdown，任务产出的图片可在回复里预览。

在发送框为本轮选择权限。对话会记住上一次发送用的档位。Master 分发出去的 Worker 会继承该档位。

| 档位 | 行为 |
| --- | --- |
| 请求批准 | Pi 和 Devin 的文件写入与命令可在工作台审批。 |
| 帮我批准 | Devin 使用 Smart。Pi 会自动批准明确范围内的编辑，命令仍可在工作台审批。 |
| 完整权限 | Devin 会话自动切到 Bypass，Pi 的工具无需工作台逐条批准。Devin 仍执行组织权限规则。 |

Pi 通过原生配置管理提供商及凭证。可以用 Pi 的命令行安装自己信任的 Pi 软件包，Pi Worker 会按原生规则加载已配置的扩展。工作台自带 Master 分发和 Worker 审批扩展。Devin Worker 通过 ACP 使用 Devin 自己的工具、Skill、MCP 和权限机制。[Pi 配置与扩展文档](https://docs.pi.dev/latest/packages) · [Devin 权限文档](https://docs.devin.ai/cli/reference/permissions)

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
| `prompt`、`projectDir` | 完整任务文本和项目的绝对目录。 |
| `attachments` | Master 明确分配的附件，包含 `id`、`name`、`mimeType`、`size` 和本地临时数据路径 `path`。 |
| `parameters` | 扩展默认参数、任务参数及 `dependencyResults`。 |
| `getCredential(name)` | 读取本扩展声明的凭证。 |
| `progress(message, percent?)` | 上报任务进度，百分比取值 0–100。 |
| `signal` | 传给 `fetch` 等异步操作的取消信号。 |

```js
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export default async function run(context) {
  const path = '.pi-devin-artifacts/' + context.taskId + '/note.txt';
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

状态可以是 `succeeded`、`failed` 或 `cancelled`。失败可补充 `error`。文件和素材路径限定在项目内。内置 Ark 扩展支持图片和视频参考输入，使用任务独占的 `.pi-devin-artifacts/<任务 ID>/` 存放素材。Seedance 取消会结束本地轮询，并尝试通过方舟接口取消远端排队任务。[Seedream API](https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh) · [Seedance API](https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh)

## 验收

```powershell
npm test
npm run build
npm pack --dry-run
```

自动化测试使用本地模型测试服务，覆盖 Pi 原生 RPC 分发、路由回退、并发冲突锁、审批、取消、素材下载、凭证脱敏和原生会话恢复。[实施决定与验收](docs/implementation-decisions.md)
