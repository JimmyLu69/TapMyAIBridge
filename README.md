<img src="logo.svg" width="84" alt="TapMyAI">

# TapMyAI Bridge

[![Desktop compatibility](https://github.com/JimmyLu69/TapMyAIBridge/actions/workflows/test.yml/badge.svg)](https://github.com/JimmyLu69/TapMyAIBridge/actions/workflows/test.yml) · [MIT](LICENSE) · [Releases](https://github.com/JimmyLu69/TapMyAIBridge/releases)

Optional, self-hosted companion for TapMyAI on iOS. It connects to a running [Strata desktop](https://github.com/Niko1221/Strata) instance over your private Tailscale network. This is an independent project. The iOS app, Strata itself and user data are not part of this repository.

普通聊天只需模型 API。Bridge 可以让手机同步电脑对话、加载和卸载模型、查看电脑状态、使用桌面助手及工具审批、运行后台任务、导入指定资料目录。电脑需保持开机并登录。

## 一键安装 · Quick install

1. 在同一台电脑上打开 Strata 和 [Tailscale](https://tailscale.com/download)，让手机加入同一个私人网络。在 Strata 开启 API，设置独立的强密钥，确保手机能通过电脑的 Tailscale 地址访问模型 API。
2. 在**电脑**上下载对应的 v1.7.1 压缩包，解压后运行。请使用当前桌面用户，无需 sudo。可以先核对 [SHA256SUMS](https://github.com/JimmyLu69/TapMyAIBridge/releases/download/v1.7.1/SHA256SUMS) 或检查安装器源码。
3. 将安装器显示的 Base URL 和 Strata 的 API Key 填入 iOS 的「连接设置」，控制地址默认留空。在「网络诊断」检查 API 和 Bridge。连接失败时先确认两端 Tailscale 在线、API 端口正确、Strata 正在运行。

| 系统 | 安装包 | 解压后运行 | 登录时启动 |
| --- | --- | --- | --- |
| Windows 10/11 | [Windows ZIP](https://github.com/JimmyLu69/TapMyAIBridge/releases/download/v1.7.1/TapMyAIBridge-windows.zip) | 双击 `Install-Windows.cmd` | 当前用户计划任务 TapMyAIBridge |
| macOS | [macOS tar.gz](https://github.com/JimmyLu69/TapMyAIBridge/releases/download/v1.7.1/TapMyAIBridge-macos.tar.gz) | 双击 `Install-macOS.command`，或在解压目录运行 `sh install.sh` | 用户 LaunchAgent |
| Linux | [Linux tar.gz](https://github.com/JimmyLu69/TapMyAIBridge/releases/download/v1.7.1/TapMyAIBridge-linux.tar.gz) | 在解压目录运行 `sh install.sh` | systemd 用户服务 |

安装包是公开脚本，没有平台代码签名。支持 x64 和 ARM64，Linux 自动下载的运行时面向 glibc 系统。安装器复用可用的 Node.js 22+，找不到时从 [Node.js 官方站](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt) 下载 v24.24.0，核对安装器内置的 SHA-256 后使用私有副本。无需 npm。Windows 使用系统 PowerShell 和任务计划程序，macOS 和 Linux 在缺少 Node 时需要 curl、tar 和 SHA-256 工具。

安装器只读 Strata 配置以检查是否已设置密钥，不复制密钥。默认在 Windows 的 `%LOCALAPPDATA%\TapMyAIBridge` 或 macOS / Linux 的 `~/.tapmyai-bridge` 保存程序、配置和本地数据。自动识别优先使用 Tailscale CLI，也可指定环境变量。不会自动更改防火墙或打开公网端口。

## 权限与数据

**仅供自己可信的设备使用。** 能访问 Bridge 并持有此 API Key 的客户端可读取、更新和删除对话，控制本机模型和桌面助手，进行工具审批，并读取你开放的资料。请在 Tailscale 中限制访问设备，不要将这两个端口转发到公网。Bridge 通过 HTTP 在 Tailscale 内工作，自己不提供 TLS。仅支持本机 Tailscale IPv4 或本地测试地址 127.0.0.1，不监听所有网卡。

Bridge 依赖 Strata 的本机控制接口和 `~/.strata/data/state.json` 中的 `serving.apiKey`。每次请求重新读取密钥。不同 Strata 版本的内部接口可能变化。聊天备份、图片缓存、任务输出与日志在安装目录以明文保存。后台任务保存规则见下文。不要公开安装目录或提交它的内容。

## 同步保护

从 v1.7.1 起，Bridge 使用安装目录中的 `.sync-id` 和 Strata 数据目录区分电脑。更新时保留此文件，换电脑时另建服务器。新版手机端会在同步时核对标识，Bridge 也会拒绝标识不符的写入。标识用于防止误操作，认证仍使用 Strata API Key。

## 检查、升级和卸载

在**解压目录**执行以下命令。先等待任务结束，备份安装目录，再升级或卸载。升级请用新版本解压目录。

| 操作 | Windows PowerShell | macOS / Linux |
| --- | --- | --- |
| 检查前提，不注册服务 | `.\Install-Windows.cmd check` | `sh install.sh check` |
| 安装或更新 | `.\Install-Windows.cmd install` | `sh install.sh install` |
| 检查监听与鉴权要求 | `.\Install-Windows.cmd status` | `sh install.sh status` |
| 移除服务和程序 | `.\Install-Windows.cmd uninstall` | `sh install.sh uninstall` |

安装器的状态检查不会发送 API Key，会核对 Bridge 是否要求认证。最终以手机上的网络诊断为准。卸载保留配置、缓存和记录，确认不再需要后可手动移除安装目录。Linux 没有 systemd 用户会话时可自行安装 Node.js 22+，设置 `STRATA_BRIDGE_HOST` 后在解压目录用 `node bridge.mjs` 前台运行。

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

## 后台任务回执

手机在「连接设置」开启任务完成通知或实时活动后，为每个进行中的后台任务下载一份状态回执。Bridge 通过现有的鉴权端口提供 `GET /bridge/tasks/<UUID>/receipt`，无需新增端口、第三方服务或推送密钥。回执在任务结束时完成下载，只含任务号、状态、生成量和耗时。最多同时等待 24 个下载。下载断线不影响电脑上的推理。

升级后可从「连接设置 → 网络诊断」查版本。测试时先保持在线，提交一个长任务，看到运行状态后锁屏，再检查完成提醒与结果。系统调度或网络可能延迟通知，强制关闭 App 可能取消下载，请重新打开 App 取回结果。

## 验收与留存

1. 在 App 的「工作台 → 电脑监控」查看 CPU 和内存。GPU 读数依赖可运行的 `nvidia-smi` 和硬件支持，缺失项不显示。模型加载和卸载沿用 Strata 控制接口。
2. 先在电脑上加载一个聊天模型。手机从「后台任务」发一个长问题，确认任务已开始，再离开 App 或断开手机网络。电脑会继续生成。重新连接，打开同一服务器，核对原任务的内容和状态。只尝试查询原任务，避免重复提交。
3. 同时运行 1 个后台任务，另可排队 8 个。单次输入不超过 512000 字节，输出和思考合计上限 2 MiB，运行上限 24 小时。桥接服务重启后，未结束的任务标为中断，不会悄悄重跑。
4. 电脑的 `task-results` 下保存明文 JSON，包括结果、思考、模型和进度。工作中约每 2 秒落盘。文件不单独保存输入和密钥，模型回复本身仍可能包含敏感内容。结束的任务按最近 100 条和 7 天清理，启动时及运行期间定期检查。可在手机详情页选择两端一起删除。只删除手机记录或移除服务器会保留电脑文件，直至电脑清理。

## 开发验证

在仓库根目录运行 `node --test setup.test.mjs tasks.test.mjs`。测试使用临时配置与回环服务器，不会安装服务。用 `node simulator-fixture.mjs` 可以启动临时模拟端点，按回车结束。用 `python3 package.py` 将三份安装包和校验清单写入 `dist/`。只会打包显式列出的文件。

## License

[MIT](LICENSE) © 2026 JimmyLu69
