<img src="logo.svg" width="84" alt="TapMyAI">

# TapMyAI Bridge

[使用帮助 / Support](https://jimmylu69.github.io/TapMyAIBridge/support/) · [隐私政策 / Privacy](https://jimmylu69.github.io/TapMyAIBridge/privacy/)

[![Desktop compatibility](https://github.com/JimmyLu69/TapMyAIBridge/actions/workflows/test.yml/badge.svg)](https://github.com/JimmyLu69/TapMyAIBridge/actions/workflows/test.yml) · [MIT](LICENSE) · [Releases](https://github.com/JimmyLu69/TapMyAIBridge/releases)

Optional, self-hosted companion for TapMyAI on iOS. Connect to Ollama, LM Studio, llama.cpp, vLLM, MLX LM and other local servers over Tailscale. [Strata desktop](https://github.com/Niko1221/Strata) is optional. This is an independent project. The iOS app, Strata itself and user data are not part of this repository.

用 iPhone 扫码，把电脑上的模型服务加到 TapMyAI。让 Ollama 起草、LM Studio 复核、Strata 整理报告，手机锁屏后电脑继续执行。普通聊天只需模型 API。使用 Bridge 时，电脑需保持开机、登录且不休眠。

## 一键安装 · Quick install

1. 在电脑启动模型服务和 [Tailscale](https://tailscale.com/download)，让手机加入同一私人网络。如使用 Strata，请开启它的 API 并设置强密钥。通过 Bridge 配对时，模型服务可以只监听本机回环地址。使用其他服务无需安装 Strata。
2. 在**电脑**上下载下表中适合你系统的正式版压缩包，解压后运行。请使用当前桌面用户，无需 sudo。可以先核对 [SHA256SUMS](https://github.com/JimmyLu69/TapMyAIBridge/releases/latest/download/SHA256SUMS) 或检查安装器源码。
3. 选择实际运行的服务。安装成功后，打开手机「连接设置 → 扫码配对」，核对电脑地址和服务列表，确认无误后点「同意并添加」。用「网络诊断」分别测试模型 API 和 Bridge。如果手机端还不支持配对，可按下方示例手动添加。

| 系统 | 安装包 | 解压后运行 | 登录时启动 |
| --- | --- | --- | --- |
| Windows 10/11 | [Windows ZIP](https://github.com/JimmyLu69/TapMyAIBridge/releases/latest/download/TapMyAIBridge-windows.zip) | 双击 `Windows-GUI.cmd`，或运行 `Install-Windows.cmd` | 当前用户计划任务 TapMyAIBridge |
| macOS | [macOS tar.gz](https://github.com/JimmyLu69/TapMyAIBridge/releases/latest/download/TapMyAIBridge-macos.tar.gz) | 双击 `Install-macOS.command`，或在解压目录运行 `sh install.sh` | 用户 LaunchAgent |
| Linux | [Linux tar.gz](https://github.com/JimmyLu69/TapMyAIBridge/releases/latest/download/TapMyAIBridge-linux.tar.gz) | 在解压目录运行 `sh install.sh` | systemd 用户服务 |

安装包是公开脚本，没有平台代码签名。支持 x64 和 ARM64，Linux 自动下载的运行时面向 glibc 系统。安装器复用可用的 Node.js 22+，找不到时从 [Node.js 官方站](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt) 下载 v24.24.0，核对安装器内置的 SHA-256 后使用私有副本。无需 npm。Windows 使用系统 PowerShell 和任务计划程序，macOS 和 Linux 在缺少 Node 时需要 curl、tar 和 SHA-256 工具。

选择 Strata 时，安装器只读其配置以检查密钥，不复制 Strata 密钥。默认在 Windows 的 `%LOCALAPPDATA%\TapMyAIBridge` 或 macOS / Linux 的 `~/.tapmyai-bridge` 保存程序、配置和本地数据。自动识别优先使用 Tailscale CLI，也可指定环境变量。不会自动更改防火墙或打开公网端口。

**Quick start in English**

1. Start a model server on your computer and connect both devices to your own Tailscale network. For Strata, enable its API and set a key. Direct chat can also work without Bridge.
2. Download the matching archive above and extract it. Double-click `Windows-GUI.cmd` (or `Install-Windows.cmd` for a console) or `Install-macOS.command`. On Linux, open the extracted folder in a terminal and run `sh install.sh`. Use your desktop account without sudo. Choose the running services and confirm their ports.
3. In TapMyAI, open **Connection settings → Scan to pair**. Check the computer and services before tapping **Agree and add**. The code works once and expires three minutes after creation. In the extracted folder, run `.\Install-Windows.cmd pair` in PowerShell or `sh install.sh pair` on macOS or Linux to replace it. Keep codes, keys, links and screenshots private.
4. Keep your computer awake for queued tasks. Run `status` with the same launcher to check Bridge. Wait for tasks to finish before updating or uninstalling. Uninstall keeps your settings, keys and local data.

## 2.2 · 电脑端维护 / Desktop maintenance

**Windows**　解压整个 ZIP，双击 `Windows-GUI.cmd`。勾选要连接的服务，填入实际端口，点「安装」。已有安装会预选原来的服务；取消勾选再安装会停止提供该服务。多个模型服务不能共用一个监听端口。安装后点「配对手机」，在独立窗口扫码。二维码只在配对窗口显示。

**连接失败**　先点「诊断」。Bridge 一栏检查手机连接入口，API 一栏检查模型服务；Strata 另有桌面端检查。上游要求身份验证时，只确认能连通，不发送密钥，也无法确认模型可用。诊断只从本机发起，手机上的 Tailscale 和防火墙仍需另行检查。

**修复**　从同版或更新的完整安装包运行。保留已选服务、端口、密钥和任务记录，重新部署程序并注册用户登录启动项，再检查连接。如果原 Tailscale 地址已消失，会尝试识别新地址。不会把仅限本机的地址改成网络地址。缺少配置或密钥时先从备份恢复；不会自动重置密钥、修改防火墙或启动模型服务器。若最终诊断提示模型离线，请检查对应服务。

**自动更新默认关闭**。用 `auto-on` 开启后，当前用户的任务计划程序、launchd 或 systemd 用户计时器会在当地时间每天中午检查 GitHub 正式版。检查会向 GitHub 发出网络请求，不发送聊天或配置。三个平台共用 ZIP 中的 Node.js 源码，更新器只用本地 Node 运行安装程序，不执行压缩包中的 Windows 启动器。校验发布地址、版本和 GitHub 给出的 SHA-256；这不等同于独立代码签名。只在发现新版本且 Bridge 空闲时安装。若正忙，下次计划运行时再试，也可手动更新。旧版首次升级仍需自己确认没有正在生成的普通对话。运行 `auto-off` 或卸载会取消每日任务。

**流式回复**　等待首个数据块最多 5 分钟，之后连续 2 分钟没有新数据会中断。Bridge 不自动重发生成请求，以免生成两次。Strata 支持时可重新连接同一轮。电脑后台任务可重新查询，已收到的部分内容会尽量保留。

**English**　Run `diagnose` to check each Bridge route and model server separately without sending a key. An authentication challenge only confirms reachability. Use `repair` from a complete package to reinstall the service without changing your keys. Restore missing keys from backup first. Use `update` to check GitHub for a newer stable release, or opt in to a daily noon check with `auto-on`. Turn it off with `auto-off`. The updater uses the shared Node sources in the Windows ZIP on all three platforms and checks the GitHub SHA-256 digest. Busy installations defer updates. Streams time out after five minutes without initial data or two minutes of inactivity thereafter. Requests are never replayed automatically.

## 扫码配对

只有交互式终端会显示二维码和配对链接，编码在本机完成。可以直接扫码、从照片识别或粘贴链接。扫描前请确认是自己的电脑，**不要分享链接、终端截图或屏幕录制**。能连上该电脑并拿到有效配对码的人可以取得码内服务的长期访问密钥。

- 配对码 3 分钟内有效，只能兑换一次。重新生成会立即使旧码失效。手机可以只选其中几个服务。若只需连接一个服务，建议用下方的单服务命令。
- 在**解压目录**重新生成配对码。Windows PowerShell 运行 `.\Install-Windows.cmd pair`，macOS 或 Linux 运行 `sh install.sh pair`。只配对 Ollama 时将 `pair` 换成 `pair-ollama`，其他服务按下表替换。终端过窄时请放宽窗口或粘贴链接。
- 二维码中只有地址、服务标识和临时随机码，电脑只保存临时码的摘要。确认后，手机在 Tailscale 内向该电脑的 `POST /bridge/pair` 兑换密钥并存入钥匙串。从 2.2.0 起，每次扫码都给每项服务签发独立的 180 天密钥，电脑只保留设备编号、时间、服务名和密钥摘要。到期后需重新扫码。

### 在电脑上移除设备（需要 2.2.0 或更新版本）

在解压目录运行下表命令。每次扫码对应一条记录，可按配对时间和服务识别。请记下设备编号，不要记录密钥。

| 操作 | Windows PowerShell | macOS / Linux |
|---|---|---|
| 查看设备 | `.\Install-Windows.cmd devices` | `sh install.sh devices` |
| 移除设备（把 ID 换成 16 位编号） | `.\Install-Windows.cmd revoke-ID` | `sh install.sh revoke-ID` |
| 拒绝共享密钥 | `.\Install-Windows.cmd devices-only` | `sh install.sh devices-only` |

移除后，该次配对的所有服务都会拒绝新请求，未使用的任务回执和工作流授权也会失效。已开始的流和任务不会被中断。同一台手机若扫过多次，请移除它的每条记录。

旧版扫码和手动填写的共享密钥默认继续有效，无法逐台撤销。先给可信设备重新配对并验证，再运行 `devices-only`。重新扫码可能新增服务器，旧聊天仍属于原连接，请保留原配置。需要恢复共享密钥时使用 `allow-shared`，此前流出的共享密钥也会恢复访问。若 Strata API Key 泄露，还需在 Strata 中轮换，Bridge 无法禁用直连。

手机不能开启 `bypass`（自动执行工具）。旧对话继续时默认改用逐次询问，不改写桌面历史。自动模式仅限在电脑上使用。持有有效凭据的客户端仍可逐项批准工具，请限制 Tailscale 访问。

**Device access (2.2.0+)** Each scan issues separate 180-day keys per service. Run the installer with `devices` to list IDs, then `revoke-ID` to block new requests from one pairing. Existing streams and jobs continue. After re-pairing all trusted phones, run `devices-only` to block legacy shared credentials. Use `allow-shared` to restore them. Rotate exposed upstream keys separately. Phones cannot select `bypass`. Older automatic conversations resume in manual mode.

- 新增服务器默认关闭桌面对话同步。同地址同密钥的已存连接会沿用原有设置。已有的直连配置可以继续使用。Strata 通过 Bridge 配对时的 Base URL 是 `http://100.x.x.x:47835/v1`，Bridge 地址为 `http://100.x.x.x:47835`，两个地址均使用 Bridge 端口。
- 安装器只为已启用的服务发码。`install-ollama` 只展示 Ollama 的码，`pair` 展示全部已启用服务。没有相机权限也可以手动添加。

## 本地模型服务

在同一台电脑上可以同时运行多个模型服务。每个服务使用不同的本机端口。手机通过 Tailscale 连接 Bridge 的 47835 端口，Bridge 只向电脑的 127.0.0.1 转发受支持的接口。无需向局域网开放模型端口。模型及其 API 服务需自行安装并启动。

| 服务与接口说明 | 安装标识 | 预设端口 | 模型管理 |
| --- | --- | ---: | --- |
| [Ollama](https://docs.ollama.com/api/openai-compatibility) | ollama | 11434 | 加载、卸载、保留时间 |
| [LM Studio](https://lmstudio.ai/docs/developer/rest/load) | lmstudio | 1234 | 原生 API v1 加载、实例卸载、上下文设置 |
| [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) | llamacpp | 8080 | 路由模式提供状态时可加载、卸载 |
| [vLLM](https://docs.vllm.ai/en/latest/serving/openai_compatible_server/) | vllm | 8000 | 选择已提供的模型 |
| [SGLang](https://github.com/sgl-project/sglang/blob/main/docs/docs/get-started/quickstart.mdx) | sglang | 30000 | 选择已提供的模型 |
| [MLX LM](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/SERVER.md) | mlx | 8080 | 选择已提供的模型 |
| [oMLX](https://github.com/jundot/omlx) | omlx | 8000 | 状态接口可用且模型 ID 为单段时可加载、卸载 |
| [Jan](https://docs.jan.ai/desktop/api-preference) | jan | 1337 | 选择已提供的模型 |
| [LocalAI](https://localai.io/docs/getting-started/models/) | localai | 8080 | 选择已提供的模型 |
| [Xinference](https://inference.readthedocs.io/en/stable/user_guide/client_api.html) | xinference | 9997 | 选择已提供的模型 |
| 其他 OpenAI 兼容服务 | openai | 8080 | 选择已提供的模型 |

以上端口是可修改的预设。服务器需要能响应 `GET /v1/models` 和 `POST /v1/chat/completions`。图片、思考字段和 `/v1/embeddings` 取决于引擎版本和模型。聊天、后台任务、任务回执、电脑监控和指定目录只读导入均可独立使用，无需 Strata。电脑聊天同步、桌面助手与工具审批仍需 Strata。

### 安装示例

- 使用安装菜单选择服务编号，可用英文逗号多选。按提示填写实际端口。现有安装会保留已经启用的服务。也可以直接运行 `sh install.sh install-ollama` 或 `.\Install-Windows.cmd install-lmstudio` 追加一个服务。
- 手动连接时，在手机「服务器管理」添加同名服务。粘贴终端显示的完整 Base URL，例如 `http://100.x.x.x:47835/local/ollama/v1`。用文本编辑器打开安装器显示的 `ollama.key`，把文件内的密钥填入 API Key。其他服务按各自安装标识使用独立地址与密钥。请勿公开密钥文件。
- 电脑模型服务如果要求认证，将其自身的令牌写入 Bridge 安装目录的 `<标识>.upstream-key` 文件，例如 `jan.upstream-key`。只写令牌，不带 Bearer。限制文件仅本人可读。此令牌只用于电脑本机请求，手机上的 Bridge 密钥不会转交给模型服务。
- 仅共享主动指定的资料目录。设置 `TAPMYAI_OLLAMA_LIBRARY_DIR` 等变量后重新运行安装器。本地服务只分享这个目录的第一层。目录、端口与密钥按服务隔离，任务保存在独立的 `task-results-<标识>` 目录里。

非交互安装可指定完整的服务列表，未列出的服务会停用。若已有 Strata 也要继续使用，请在列表中包含 `strata`。以下示例同时启用三个本地服务，并为 vLLM 指定端口。

```sh
TAPMYAI_SERVICES=ollama,lmstudio,vllm TAPMYAI_VLLM_PORT=8001 sh install.sh
```

```powershell
$env:TAPMYAI_SERVICES = 'ollama,lmstudio,vllm'
$env:TAPMYAI_VLLM_PORT = '8001'
.\Install-Windows.cmd install
```

默认的直连方式仍然可用。直接填写模型 API 地址时使用模型服务自己的密钥。Bridge 模式请另建服务器，避免把原有对话或密钥迁移到其他目标。

## 权限与数据

**仅供自己可信的设备使用。** 能访问 Bridge 并持有 Strata 服务有效凭据的客户端可读取、更新和删除对话，控制本机模型和桌面助手，进行工具审批，并读取你开放的资料。请在 Tailscale 中限制访问设备，请勿把服务端口转发到公网。Bridge 通过 HTTP 在 Tailscale 内工作，自己不提供 TLS。仅支持本机 Tailscale IPv4 或本地测试地址 127.0.0.1，不监听所有网卡。

Strata 模式依赖 Strata 的本机控制接口和 `~/.strata/data/state.json` 中的 `serving.apiKey`。每次请求重新读取密钥。不同 Strata 版本的内部接口可能变化。聊天备份、图片缓存、任务输出与日志在安装目录以明文保存。后台任务保存规则见下文。不要公开安装目录或提交它的内容。

## 同步保护

从 v1.8.0 起，两端删除需要新版手机端传入已确认的会话版本和安装标识。Bridge 检查版本、运行状态并备份，再次检查后向 Strata 提交删除。若版本变化，手机取消删除并重新拉取会话。旧客户端的无版本删除会被拒绝。请同时更新手机端和 Bridge。最终的原子条件删除仍取决于 Strata 是否接受版本条件。

从 v1.7.1 起，Bridge 使用安装目录中的 `.sync-id` 和 Strata 数据目录区分电脑。更新时保留此文件，换电脑时另建服务器。新版手机端会在同步时核对标识，Bridge 也会拒绝标识不符的写入。标识用于防止误操作，认证使用设备密钥或兼容模式下的 Strata API Key。

## 检查、升级和卸载

在**解压目录**执行以下命令。先等待任务结束，备份安装目录，再升级或卸载。升级请用新版本解压目录。

| 操作 | Windows PowerShell | macOS / Linux |
| --- | --- | --- |
| 检查前提，不注册服务 | `.\Install-Windows.cmd check` | `sh install.sh check` |
| 安装或更新 | `.\Install-Windows.cmd install` | `sh install.sh install` |
| 检查监听与鉴权要求 | `.\Install-Windows.cmd status` | `sh install.sh status` |
| 逐项诊断 | `.\Install-Windows.cmd diagnose` | `sh install.sh diagnose` |
| 保留设置修复 | `.\Install-Windows.cmd repair` | `sh install.sh repair` |
| 立即检查并更新 | `.\Install-Windows.cmd update` | `sh install.sh update` |
| 开启每日更新 | `.\Install-Windows.cmd auto-on` | `sh install.sh auto-on` |
| 关闭每日更新 | `.\Install-Windows.cmd auto-off` | `sh install.sh auto-off` |
| 移除服务和程序 | `.\Install-Windows.cmd uninstall` | `sh install.sh uninstall` |

运行 `check` 只会检查本机配置。安装后用 `status` 检查已选服务是否响应并要求认证，检查时不会发送 API 密钥。如果 Tailscale 地址变了，请重新运行安装程序，再用 TapMyAI 的「网络诊断」检查连接。

卸载保留配置、缓存和记录，确认不再需要后可手动移除安装目录。Linux 没有 systemd 用户会话时可自行安装 Node.js 22+，设置 `STRATA_BRIDGE_HOST` 后在解压目录用 `node bridge.mjs` 前台运行。

如果更新后启动失败，安装程序会尝试恢复之前的程序和配置并检查旧服务。如果提示自动恢复未完成，先保留提示中的 `.update-…` 目录和安装目录，核对 Tailscale 地址、端口和 `bridge.log` 后再重试。不要把配置、日志或密钥发到公开的 Issues。

**从 v1.6.0 升级**　原名为 StrataChatBridge。直接运行新安装器即可沿用旧版的 `%LOCALAPPDATA%\StrataChatBridge` 或 `~/.stratachat-bridge` 目录、配置与启动项。若新旧目录同时存在，请先备份并检查两份数据，再保留需要的目录。

**从 v1.5 及更早的 Windows 版迁移**　请暂停并注销旧的 `StrataChatBridge` 计划任务，结束该目录运行的 watchdog 和 Bridge 进程。只处理旧版 Bridge，保留 Strata 和其他 Node 进程。若旧目录与新安装路径相同，先移到其他位置备份。新安装器不会覆盖旧版任务或接管无标记的目录。旧记录保留在原目录，不会自动搬迁。

## 端口与地址

在安装前设置下列环境变量，或修改安装目录的 `bridge-config.json` 后重跑安装。环境变量优先。只在需要时修改，Tailscale 地址变更后请重跑安装。

| 环境变量 | 用途 |
| --- | --- |
| `STRATA_BRIDGE_HOST` | 电脑的 Tailscale IPv4，默认自动检测。请勿填写手机地址。 |
| `STRATA_BRIDGE_PORT` | 手机调用 Bridge 的端口，默认 47835。 |
| `STRATA_API_PORT` | OpenAI 兼容 API，默认 47832。 |
| `STRATA_API_HOST` | 电脑上调用模型的地址。默认 127.0.0.1，若只在 Tailscale 上提供服务则填本机 Tailscale IPv4。 |
| `STRATA_PORT` | Strata 内部控制端口，默认 47831，始终只通过本机访问。 |
| `STRATA_HOME` | Strata 配置根目录的绝对路径，默认用户目录下的 `.strata`。 |
| `STRATA_LIBRARY_DIR` | 可选。资料导出的专用文件夹绝对路径，默认关闭。 |

## 资料目录

可新建一个专用目录，如 `D:\SharedWithTapMyAI`，将愿意导入手机的文件复制进去，再设置 `STRATA_LIBRARY_DIR`。持有本机 API Key 且能连上 Bridge 的客户端可以读取此目录中支持的文件。不要指定个人主目录、整个项目目录或包含密钥的目录。

默认只列出目录第一层的常规文件，跳过点号或波浪号开头的文件、符号链接和硬链接。若希望同时导入子目录，可将 Windows 用户环境变量 `STRATA_LIBRARY_RECURSIVE` 设为 `1` 并重新启动 Bridge，最多进入 8 层。启用前请确认子目录的内容也适合分享给持有此密钥的客户端。

支持 PDF、DOCX、TXT、Markdown、Swift、Python、JavaScript 等，以及 JPEG、PNG、HEIC、WebP 图片。单个文件最大 20 MB，提取正文最多 200 KB。扫描 PDF 的无文字页和图片由手机执行 OCR。目录只读，手机不会更改电脑文件。

在「工作台 → 知识库 → TapMyAI Bridge」选择个别文件，或开启「跟踪电脑目录」导入整个目录。客户端按来源、相对文件名和版本比对，未变化的文件只查清单。电脑移除的文件仍可在手机查看，默认不再参与搜索。更改共享根目录后需重新确认跟踪。取消 `STRATA_LIBRARY_DIR` 并重启 Bridge 可停止共享。

## 聊天接力和多模型工作流

- **转到后台**。在聊天页选择「＋ → 转到后台」，核对目标和上下文范围。可带上历史、引用、附件、系统提示及已启用的记忆，或仅发送本轮。正在流式回答时，手机先检查 Bridge 支持，再停止当前流，电脑按已有正文发起新的续写请求。续写可能重述或遗漏内容。
- **电脑运行工作流**。为每一步选择模型，确认后由同一个 Bridge 串行执行 1 至 8 步。每一步接收问题、所选资料片段及此前步骤的正文。独立思考字段和已识别的思考标签不会传给下一步。请先加载需要的 Strata 模型。跨电脑流程可在手机前台运行。
- **按服务授权**。手机分别使用每个参与服务的密钥请求授权。第二个及后续不同服务通过 `POST /bridge/tasks/grant` 发放与任务、来源和目标绑定的单次授权，2 分钟有效，只保留在内存。工作流提交后，任务由发起服务管理和保存，参与服务只能收到各自步骤的输入。授权过期不影响已接受的任务。
- **任务中心**。接收成功后可以锁屏或临时断开手机网络。每个 Bridge 同时执行一个后台推理任务，最多再排 8 个。不同服务共用队列，独立保存结果。模型切换和后台推理互斥。直连聊天及其他客户端产生的请求不在队列内。
- **恢复结果**。手机重连后按原任务号查询。若对话已编辑或删除，接力结果留在任务中心。Bridge 或电脑重启会中断未完成的任务，已完成的工作流步骤可在手机端查看。请手动确认后再继续。

## 可选的远程下载

默认关闭。电脑管理员可按需启用 [Ollama 拉取](https://docs.ollama.com/api/pull) 或 [LM Studio 下载](https://lmstudio.ai/docs/developer/rest/download)。在已安装服务的解压目录执行下列命令，保留当前服务列表，再用手机「模型中心 → 下载模型」。

```sh
TAPMYAI_MODEL_DOWNLOADS=ollama,lmstudio sh install.sh install
```

```powershell
$env:TAPMYAI_MODEL_DOWNLOADS = 'ollama,lmstudio'
.\Install-Windows.cmd install
```

只启用一个服务时填写其标识。改为 `off` 并重新运行安装器即可关闭。此设置保存在电脑端。启用后，持有该服务 Bridge 密钥的设备可请求电脑下载模型，会消耗网络流量和磁盘空间。请自行确认模型许可、来源及剩余空间。

仅接受模型标识，例如 Ollama 的 `model:tag` 或 LM Studio 的 `publisher/model`，不接受自定义下载网址、文件路径和额外参数。Bridge 每次只跟踪一个下载请求。Ollama 显示已报告分层的合计进度，LM Studio 通过[状态接口](https://lmstudio.ai/docs/developer/rest/download-status)查询进度。停止跟踪 LM Studio 不会取消实际下载，请在电脑上管理。引擎版本和权限会影响可用性。

## 后台任务回执

Bridge 2.0.1 与 TapMyAI 1.2 开始，手机先在前台向同一服务申请一次性任务回执凭证。凭证限制到一条任务，需在十分钟内首次使用。系统后台下载只携带该凭证，不再携带长期 API Key。凭证无法读取任务正文、执行操作或用于其他服务。下载中断或电脑端重启后，重新打开 App 可刷新进度并重新申请。旧版客户端仍可按原协议访问。新版手机配旧版 Bridge 可在前台取回结果，后台完成提醒需先更新 Bridge。

手机在「连接设置」开启任务完成通知或实时活动后，为每个进行中的后台任务下载一份状态回执。Bridge 通过现有的鉴权端口提供 `GET /bridge/tasks/<UUID>/receipt`，无需新增端口、第三方服务或推送密钥。回执在任务结束时完成下载，只含任务号、状态、生成量和耗时。最多同时等待 24 个下载。下载断线不影响电脑上的推理。

升级后可从「连接设置 → 网络诊断」查版本。测试时先保持在线，提交一个长任务，看到运行状态后锁屏，再检查完成提醒与结果。系统调度或网络可能延迟通知，强制关闭 App 可能取消下载，请重新打开 App 取回结果。

## 验收与留存

1. 在 App 的「工作台 → 电脑状态」查看 CPU 和内存。GPU 读数依赖可运行的 `nvidia-smi` 和硬件支持，缺失项不显示。模型加载和卸载沿用 Strata 控制接口。
2. 先在电脑上加载一个聊天模型。手机从「任务中心」发一个长问题，确认任务已开始，再离开 App 或断开手机网络。电脑会继续生成。重新连接，在任务中心核对原任务的内容和状态。只尝试查询原任务，避免重复提交。
3. 同时运行 1 个后台任务，另可排队 8 个。普通任务与工作流的起始问题不超过 512000 字节，接力消息最多 512 条、合计不超过 24 MiB。每个推理任务的输出和思考合计上限 2 MiB，运行上限 24 小时。桥接服务重启后，未结束的任务标为中断，不会悄悄重跑。
4. 电脑的 `task-results` 或 `task-results-<服务标识>` 下保存明文 JSON，包括结果、思考、模型和进度。工作中约每 2 秒落盘。文件不单独保存输入和密钥，模型回复本身仍可能包含敏感内容。结束的任务按最近 100 条和 7 天清理，启动时及运行期间定期检查。可在手机详情页选择两端一起删除。只删除手机记录或移除服务器会保留电脑文件，直至电脑清理。

## 开发验证

在仓库根目录运行 `python3 package.py && node --test`。测试使用临时配置与回环服务器，不会安装服务。用 `node simulator-fixture.mjs` 可以启动临时模拟端点，按回车结束。用 `python3 package.py` 将三份安装包和校验清单写入 `dist/`。只会打包显式列出的文件。

## 第三方代码

`qrcode.mjs` 来自 [qrcode-generator 2.0.4](https://github.com/kazuhikoarase/qrcode-generator) 的 JavaScript 模块，版权归 Kazuhiko Arase 所有，按 [MIT 许可](QR-LICENSE) 再分发。安装和配对无需访问二维码服务。

## License

[MIT](LICENSE) © 2026 JimmyLu69

### Strata thinking budget

Bridge 2.0.3 accepts integer thinking budgets from 0 to 1,048,576 for chat preferences and agent turns. Zero leaves the limit unset. 1K means 1,024 tokens and 1M means 1,048,576. Actual limits depend on Strata, the model and its available context.
