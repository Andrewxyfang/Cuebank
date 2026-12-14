# Cuebank

**在同一条音乐时间轴上写分镜、听节拍、改镜头。** Cuebank 是适用于 DeepSeek Harness（DSH）和 Codex 的本地视频设计工作台。你可以手动编排画面和动作，也可以让 Agent 读取指定片段、补写分镜，再逐条批注。

[**下载 DSH + Codex 通用包**](https://github.com/Andrewxyfang/Cuebank/releases/download/v0.8.61-open.8/Cuebank-DSH-Codex.zip) · [**下载 Windows x64 离线包**](https://github.com/Andrewxyfang/Cuebank/releases/download/v0.8.61-open.8/Cuebank-Offline-Windows-x64-0.8.61-open.8.zip) · [版本说明与校验值](https://github.com/Andrewxyfang/Cuebank/releases/tag/v0.8.61-open.8)

[安装](#安装) · [第一个项目](#第一个项目) · [专家咨询](#专家咨询) · [从源码构建](#从源码构建) · [Apache-2.0](LICENSE)

![Cuebank 的「末班车 · 雨夜站台」示例，音频节拍和低频曲线下方依次是段落、素材、画面、动作四条轨道](docs/workbench.png)

*示例项目「末班车 · 雨夜站台」。截图使用合成音频，安装包不包含演示项目。*

## 安装

两个安装包都支持 DSH 和 Codex，任选一个完整解压到固定位置。GitHub 的 Code → Download ZIP 只提供源码。

**Windows 10 / 11 x64 离线包**内含 Node.js、FFmpeg、FFprobe、Python 和专家运行库。预留 2 GB 空间，解压后进入 `Cuebank-Offline` 文件夹。

- 使用 DSH 时，双击 `setup-DSH.cmd`，等供应商接口验证通过后，在 DSH 中从本地添加脚本打开的插件文件夹，启用后重启 DSH。
- 使用 Codex 时，双击 `install.cmd`，完成后完全退出并重启 Codex。
- 只使用本机工作台时，双击 `start-workbench.cmd`。离线安装无需下载依赖，在线模型咨询仍需联网并自行配置密钥。

**通用包**适合已有运行环境的用户。首次安装 Codex 插件可能需要联网下载依赖。下面的步骤适用于通用包。

| 平台 | 从哪里安装 | 工作台入口 |
| --- | --- | --- |
| DSH | 解压后的 `plugins/cuebank` 文件夹 | DSH 侧栏中的 Cuebank |
| Codex | 在解压根目录双击 `install.cmd`（Windows），或运行 `node install.mjs` | 在会话中让 Agent 打开本机工作台 |

音频分析、参考片截取和成片探测需要 `ffmpeg`、`ffprobe`。将两者加入 PATH，或把 `CUEBANK_FFMPEG_DIR` 指向它们所在的目录，再重启宿主。手工编辑和本机音频分析无需模型密钥。

### DSH

1. 使用支持 Host 和 Web 客户端插件的 DSH。在插件管理中选择从本地添加，选中 **`plugins/cuebank`**，该目录下应有 `package.json` 和 `cordis.patch.yml`。
2. 启用插件并刷新页面。点击侧栏 **Cuebank → 模式**，确认能看到两种预设。
3. 如果装过其他版本，先在当前 profile 中停用旧版，或使用独立 profile，避免工具和 Skill 重名。

### Codex

准备支持 `codex plugin` 的 Codex CLI、Node.js 和 npm。推荐使用 Node.js 24 LTS。使用 Node.js 22 时请升级到 22.19 或更高版本，以满足专家模块的依赖要求。

**Windows 用户可以直接双击解压根目录下的 `install.cmd`。** Windows、macOS 和 Linux 也可以在同一目录打开终端运行以下命令。两种方式任选其一。

```sh
node install.mjs
```

安装器先检查已有专家运行库，缺少时通过 npm 按锁文件安装所需模块，并在临时目录验证供应商列表和模型目录。验证通过后，安装器会注册本地插件市场并安装 Cuebank。首次下载需要联网。请保留解压目录，供本地市场使用。

升级时建议将新版解压到新的固定目录，保留旧目录直到升级完成。安装器会将仅包含 Cuebank 的 `cuebank-local` 市场切换到新目录，保留已有项目与模型配置。

安装成功后，完全退出并重启 Codex，新建一个会话，输入下面这句话。

> 使用 cuebank-video-workflow，调用 cuebank_workbench 打开工作台，给我可点击的本机链接。

点击链接即可编辑。页面和当前会话中的 MCP 工具共用项目数据。会话结束后链接可能失效，重新调用 `cuebank_workbench` 即可。需要英文界面时，在链接末尾加 `?lang=en`。

<details>
<summary>只启动浏览器界面，或卸载 Codex 插件</summary>

在解压根目录运行以下命令可以单独启动页面，按 Ctrl+C 停止。避免与其他正在写入相同项目的会话并行使用。

```sh
node plugins/cuebank/adapters/codex/server.mjs --web
```

使用 `codex plugin remove cuebank@cuebank-local` 卸载插件。项目数据独立存放。

</details>

## 第一个项目

1. 在 **模式** 中选择「MV动画原创」，新建项目「末班车」。可以先建空项目，也可以直接选择音频并导入带时间戳的 LRC 歌词。
2. 让 Agent 先读项目，再写入一个短片段。例如下面这条请求。

   > 使用 cuebank-video-workflow，找到已有项目「末班车」。读取当前模式和前 8 秒的记录，保留已有内容。用“雨停前的最后一班车”为主题，给出两套镜头方案，等我选定后再写入段落、素材、画面和动作四条轨道。

3. 在时间轴中选中记录，调整起止时间和描述。给需要重写的镜头添加批注，再让 Agent 只处理这些批注。音频轨可作为画面切换的时间参考。
4. 在项目菜单中导出 ZIP 备份。切换默认模式只影响新项目，已有项目保留原来的模式绑定。

## 两种内置模式

新数据目录默认使用「MV动画原创」。从旧版升级时，Cuebank 会逐个核对预设的正文、配置和脚本。与原始六席原创模式或「音乐MV解析模式」一致的预设会自动更新，旧副本保存在数据目录的 `modes/.backup-*` 下。已编辑、导入、删除或添加过自定义参考资料的模式保持原样。

升级保留默认选择、项目绑定和咨询历史。保留的两个席位按原 ID 继承本机模型选择。安装包不携带个人供应商或密钥。首次安装或更新原创案例会复制约 364 MiB 文件。

| 模式 | 输入和交付 | 审核 |
| --- | --- | --- |
| **MV动画原创**（初始默认） | 以音频和歌词构思原创视觉事件，写成完整的纯文字分镜 | 12 项标准，2 席。第一席审创意、叙事与音乐，第二席审构图、动画表演与剪辑 |
| **视频解析** | 按参考片逐镜取证，写出不依赖原画的文字时间轴 | 8 项标准，0 个固定席位。附连续运动案例、结构检查和盲读导出脚本 |

两种模式都写四条人工轨：**段落**讲述事件和视点，**素材**定义视觉组件，**画面**组织空间，**动作**描述镜内变化和跨镜衔接。歌词和系统音频轨不占人工轨。原创预设的 scripts 目录附 25 组表现案例、24 段对照视频和 127 张原帧，供学习和审查，不写入项目轨道。安装包不附个人模型配置、项目或咨询历史。

两种预设的交付要求是纯文字。工作台本身仍支持自定义轨道、项目附件、图像/音频/视频片段、代码片段、工作目录、外部成片预览和人工批注。请按所选模式的规则使用；提交成片是复制并登记外部文件，不是调用渲染器。

### 可以给 Agent 的请求

- 原创：`使用当前 MV动画原创 模式，为指定项目读取音频与歌词。先比较两个不同的创意方向，再写段落、素材、画面和动作，最后分开报告结构审计与盲读结果。`
- 解析：`使用当前 视频解析，按我提供的参考片逐镜核对与拆解，保留完整原声与可核实的歌词，重点检查连续跟拍、遮挡和视点交接，只写文字时间轴，不挂载原画。`

解析预设提及的 `video_probe`、`video_storyboard`、`video_zoom` 需由宿主的视频观察工具提供，并非此包的工具。盲读须另有独立读者或宿主子 Agent。缺少观察、试听或评审条件时应标为未核，不要宣称通过。解析脚本仅需 Python 3 标准库。`cuebank_mode` 返回该模式的 `scriptsPath`，可在该目录执行：

```sh
python -X utf8 audit.py "<项目目录>/project.json" --summary
python -X utf8 blind.py "<项目目录>/project.json" "<新输出路径>/story.txt" --story-only
python -X utf8 blind.py "<项目目录>/project.json" "<新输出路径>/tracks.txt"
```

请事先创建输出目录，盲读脚本不覆盖已有文件；对第三方导入的模式，执行脚本前自行检查内容。

## 时间轴与音频

上传主音频后，内建音频轨在**同一行**叠加节拍标记和低频能量曲线。点击查看点的时间、强弱或数值及 ID。节拍是声音起始事件的强弱标记，不是恒定 BPM；低频值是约 125 Hz 低通后的线性 RMS（0–1），以每 100 ms 的窗口左端作为时间。两类点均为只读，分别用独立 ID 关联。数值不能代替实际试听。

`cuebank_read` 项目概要不展开全曲采样点。例：仅取第 1–2 秒的音频数据，不含 2 秒处的点：

```json
{"mode":"segment","projectId":"<项目 ID>","startMs":1000,"endMs":2000,"includeTracks":["音频"]}
```

返回 `audioPath`、`beats[{id,timeMs,strong}]` 与 `lowEnergy[{id,timeMs,value}]` 等字段。可以用 `mode: "record"` 回查点，或把点的 ID 写入普通记录的 `referenceRecordIds`。`cuebank_attach` 和 `cuebank_update` 支持 1–500 项同项目批次和 `expectedRevision` 并发保护；新增批次可用 `$key` 引用前面的记录。

## Agent 工具

| 功能 | 工具 |
| --- | --- |
| 打开本机工作台（仅 Codex） | `cuebank_workbench` |
| 读取与创建模式 | `cuebank_mode`、`cuebank_create_mode` |
| 项目管理 | `cuebank_create_project`、`cuebank_read`、`cuebank_delete_project` |
| 添加与修改记录 | `cuebank_attach`、`cuebank_update` |
| 咨询与交付 | `cuebank_consult_design`、`cuebank_submit_render` |

两个平台都提供 `cuebank-video-workflow` 和 `create-cuebank-mode` 两项 Skill，分别用于项目制作和自定义模式。

## 多会话使用

同一台电脑上，使用同一个 Cuebank 数据目录的 Codex 会话通过 `cuebank_workbench` 获取同一工作台地址。不同目录互相隔离。最后一个连接关闭后，服务空闲约 5 秒退出。重新打开时请重新获取地址。升级后请关闭旧进程并重启宿主，避免旧版继续写入。

咨询窗口在可见时每 3 秒检查更新，切回窗口会立即检查。同一项目的咨询按顺序写入，一次咨询选中的不同席位仍并行回答。只读查询不会把进行中的咨询改为失败。写入进程异常退出后，下一次向该席位写入时才将遗留的进行中记录标记为中断。保护范围为本机运行新版的进程。

## 专家咨询

打开工作台的 **设置 → 咨询模型供应商**，点击 **添加供应商**。首次使用时供应商列表为空，能打开模板选择和输入表单即表示服务已加载。实际咨询需要自行配置供应商和模型，费用与 Codex 订阅分开。

- DSH 的供应商和咨询会话共用同一套完整运行库。宿主路径位于 `app.asar` 内时，优先查找本地兼容运行库。离线包使用随包提供的独立运行库。
- Codex 安装器自动准备专家模块，无需另外安装 DSH 桌面端。新装的运行库位于 `~/.cuebank-experts/runtime`。已手工安装在 `~/.cuebank-experts` 的兼容版本可继续使用。手动设置 `DSH_INSTALL_DIR` 时，请使用有效的绝对路径。
- 如果只通过 Codex CLI 注册了插件，或安装中断，请在解压目录重新运行 `node install.mjs`，然后完全退出并重启 Codex。仅刷新旧工作台页面无法使旧进程加载新模块。

要使用专家，在设置中配置自己信任的供应商和模型，再在模式中为席位选择模型。先用 `action: "info"` 查询实际席位，`discuss` 和 `final_review` 均须显式选择 `targetAdvisorIds`。正式评审需制作端先自审并传入 `expectedRevision` 和 `productionApproved: true`，结论仅对应所选席位与该版本，不替代隔离盲读。

咨询可能将项目文本、路径、批注和符合条件的图片交给你选择的供应商，并可能计费。席位的轨道范围是审核职责，**不是数据隔离边界**。音频仅通过显式 `audio` 发送，单次最多 8 个项目内 WAV/MP3，合计不超过 10 秒和 10 MiB。请先确认版权、隐私和使用授权。

## 数据与迁移

| 平台 | 默认数据目录 | 自定义目录 |
| --- | --- | --- |
| DSH | `~/.dsh-cuebank-open` | `DSH_CUEBANK_OPEN_DATA_DIR` 或插件配置 `dataDir` |
| Codex | `~/.cuebank-codex` | `CUEBANK_CODEX_DATA_DIR` |

两个平台默认分开保存数据。跨平台迁移时，在源工作台导出项目和自定义模式 ZIP，在目标工作台先导入模式、再导入项目。不要让多个进程同时写入同一个项目。升级前请备份数据，尤其是从旧版 DSH 插件迁移时。

## 从源码构建

开发需要 Node.js 22+、npm、Python 3、FFmpeg 和 FFprobe。在仓库根目录执行以下命令。

```sh
npm ci --prefix adapters/codex
npm test
npm run test:codex
npm run release
```

`npm test` 验证核心逻辑和 DSH 注册。接下来的 Codex 测试构建插件，并通过 MCP 和本机页面 API 交叉读写临时项目。最终产物为 `downloads/Cuebank-DSH-Codex.zip`。如果系统的 Python 命令为 `python3`，最后一步可用 `python3 release.py`。

安装包发布在 [GitHub Releases](https://github.com/Andrewxyfang/Cuebank/releases)。维护脚本 `release_offline.py` 额外依赖仓库上一级的 `Cuebank-Offline-Windows-x64.zip`（基准版本 `0.8.61-open.5.offline.2`），该文件未随源码提供。

- `src/core/` 管理项目、模式、音频和归档，`src/design/` 负责专家会话。
- `src/index.js` 提供共享运行时和 DSH 注册入口，`src/client.js` 实现工作台，`adapters/codex/` 提供 MCP 服务和浏览器适配。
- `seed/` 保存两种内置模式，`skills/` 提供工作流说明。
- 可选测试 `npm run test:runtime` 使用模拟模型，需要设置 `DSH_INSTALL_DIR`。可用 `npm ci --prefix adapters/experts --ignore-scripts` 安装依赖，再将变量指向 `adapters/experts` 的绝对路径。
- 发布前可运行 `python adapters/codex/install-test.py`。它会解压发行包，在临时用户目录中调用 Codex CLI 完成两次安装，检查依赖复用、供应商接口、项目读写和模拟专家会话。需要 npm 能访问依赖或已有本地缓存。

## 许可

Cuebank 采用 [Apache License 2.0](LICENSE)。通用包中打包的第三方组件保留各自的许可证，详见解压后的 `plugins/cuebank/THIRD-PARTY-NOTICES.txt`。
