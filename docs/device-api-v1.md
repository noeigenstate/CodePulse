# CodePulse 局域网设备协议 v1

## 助手增量扩展（本地 0.0.27 候选）

标准客户端可在同一个设备服务上注册 `/api/v1/device/assistant/*`。以下端点沿用
现有 `X-CodePulse-Device-Token` 认证；工作状态接口仍只读，不接受 CLI 事件或
编程任务确认。未注册助手模块的宿主不提供这些路由。除 `info` 外，还须发送
`X-CodePulse-Device-Id`（1–64 字符，仅字母、数字、`-`、`_`、`:`）。设备 ID 是
同一授权下的上下文分区，不是新的认证凭据。不要在 URL 中传令牌。

| 方法与相对路径          | 请求 / 响应                                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET info`              | 语音开关、协议版本和 PCM 规格，不返回凭据或全部待办                                                                   |
| `POST text`             | `{text}`，最多 4000 字符 / 16000 字节；返回 `reply`、`draftId`、`needsConfirmation`                                   |
| `POST voice`            | `application/octet-stream`，16 kHz / 单声道 / signed 16-bit LE PCM，0.1–30 秒 / 960000 字节；返回转写和同样的建议字段 |
| `POST speech`           | `{text}`，最多 300 字符 / 3000 字节；返回原始 PCM，不是 WAV/MP3；响应头 `x-codepulse-audio-rate: 16000`               |
| `GET announcement`      | `{announcement: null}` 或 `{announcement:{id,text}}`，领取本设备的一条到期播报                                        |
| `POST announcement/ack` | `{id}` / 1000 字节上限；播放完成后回执，成功为 `{ok:true}`                                                            |

建议不会立即修改待办。设备随后发送“确认”才执行自己的未过期建议；“取消”或新输入
解除原确认关联。建议十分钟过期；三个及以上动作改到桌面查看确认。桌面与各设备的
近期对话隔离，仅保留有界内存上下文。播报后十分钟内可按该设备最近提醒提出延后。
所有动作经过类型、时间、待办修订版本检查和数据库事务；重复确认不重复创建。

语音默认关闭；用户配置的 AI/ASR/TTS 服务由桌面调用，设备不持有供应商密钥。
识别和生成串行处理；合成同时最多一个请求，超时和容量有界。异常响应只给出简短
配置/网络错误，不返回上游正文。提醒有安静时段和 30 分钟补报窗口；回执持久化，
60 秒未确认的领取可以重试。设备应在重复领取同一 ID 时重试回执，不重复播放。
电脑休眠或退出时不提供服务。LAN 仍是既有 HTTP 配对模式，应在可信局域网内使用。

### 待办页（兼容的可选显示字段）

`ambient.items` 可包含 0–6 行。每行 `{title,meta,overdue}`，`overdue` 为布尔值，
固件字符串缓冲区分别为 160 和 48 字节（含终止符）；宿主按 UTF-8 边界截断，
固件拒绝超限字段。禁止与 `ambient.imageHex` 同时使用。宿主继续提供 `ambient.text` 摘要，旧固件忽略
items 仍能显示文字；新 C/Wasm 渲染器显示复选框、标题、时间和到期标记。
此扩展不改变 v1 的工作/用量、注意力优先级、黑白翻转或刷新回执语义。

合成 400×300 样例：[空列表](device-preview-v027/todos-0.png)、
[单项](device-preview-v027/todos-1.png)、[六项](device-preview-v027/todos-6.png)。
实现与兼容性详见 [整合记录](LUMADESK-INTEGRATION.md)。

## 设备显示投影

统一宿主为桌面配置预览和 LAN API 提供同一个 projector。每个原生用户任务有
稳定编号；标题优先用会话名称，回退到工作区。明确识别的内部建议／审核会话
不进入任务生命周期；普通用户任务、用户 fork 和同项目的多个任务仍独立保留。

顺序沿用 HUD：Claude → Codex → Kimi → Grok；设备目前支持
Claude、Codex 及 Grok，尚不支持 Kimi。项目相邻，组内 provider 优先、同级先到
先得。version 2 顺序记录以哈希绑定会话首次确定的项目组；瞬时 cwd、标题、
状态和活动时间不触发重排。该规则只影响设备投影，不修改 StatusHub 的工作目录。

显示配置包含 HUD／用量模式、账号筛选、剩余／已用、环境与额度显示、页码。
设置中的草稿先预览，应用配置后原子保存并唤醒等待请求。预览是最新目标画面，
不是物理屏幕当前画面的回执。设备遥测不回传；未知环境信息不得伪造。
3／6／9 任务样例只在 renderer 使用，不能写入共享状态或应用到设备。

三行及 1／2／3 列规则、两行长标题省略和独立待确认区域由共用 C/Wasm 渲染器
实现。密集卡片优先标题，隐藏状态细节，底部持续显示账号额度。
当前运行时是黑白差分路径，未实现静态红色或三色低闪的受支持配置。

## 1. 启用服务

局域网服务默认关闭，避免 CodePulse 未经用户同意监听外部网卡。启用后默认监听
`0.0.0.0:17889`，原有 Hook API 仍只监听 `127.0.0.1:17888`。

| 环境变量                          | 默认值    | 说明                              |
| --------------------------------- | --------- | --------------------------------- |
| `CODEPULSE_DEVICE_SERVER_ENABLED` | `false`   | `1`、`true`、`yes` 或 `on` 时启用 |
| `CODEPULSE_DEVICE_SERVER_HOST`    | `0.0.0.0` | 监听地址                          |
| `CODEPULSE_DEVICE_SERVER_PORT`    | `17889`   | TCP 端口，范围 1–65535            |
| `CODEPULSE_DEVICE_TOKEN`          | 自动生成  | 可选的设备密钥，至少 16 个字符    |

未显式设置 token 时，桌面端首次启动服务会生成 32 字节随机密钥，保存到：

- macOS / Linux：`~/.codepulse/device-auth`
- Windows：`%USERPROFILE%\.codepulse\device-auth`

开发环境可以这样启动：

```bash
CODEPULSE_DEVICE_SERVER_ENABLED=1 pnpm dev
```

macOS 安装版从 Finder 启动时不会读取 shell 配置，可先完全退出托盘中的 CodePulse，
然后执行：

```bash
launchctl setenv CODEPULSE_DEVICE_SERVER_ENABLED 1
open -a CodePulse
```

如需恢复默认关闭状态：

```bash
launchctl unsetenv CODEPULSE_DEVICE_SERVER_ENABLED
```

启用后还会创建固定配对身份：

- `~/.codepulse/device-server-id`：首次生成 UUID，后续启动保持不变；
- `~/.codepulse/device-auth`：独立设备 token，不复用 `17888` Hook API 的鉴权；
- `_codepulse._tcp.local`：端口为实际设备 API 端口，TXT 仅包含
  `pv=1`、`id=<serverId>`、`path=/api/v1/device/status`。

mDNS 发布失败不会关闭 HTTP 服务，固件仍可使用 USB 配入的后备 IP 和端口。

### 1.1 App 内 USB 配网

打开“设置 → 水墨屏配网”后，Electron main process 每 2 秒枚举一次 USB CDC 串口，
并用 `CP1 hello` 确认设备身份。选择设备、输入 Wi-Fi 后，main process 会读取设备
token，发送 `provision`，再以 750 ms 间隔轮询 `getStatus`（总超时 60 秒）。只有固件
返回 `ready`，且 `provisioned`、`wifiConnected`、`desktopReachable` 均为真时，界面
才显示配网成功。

固件联网后，App 浏览 `_codepulse-dsp._tcp.local`，请求
`http://<display-ip>:17890/api/v1/device/health`，并核对 TXT `id` 与响应中的
`deviceId`。串口只在 Electron main process 打开；Wi-Fi 密码和设备 token 不进入
renderer 快照、持久化存储或日志。

## 2. HTTP 接口

| 方法  | 路径                    | 认证 | 说明               |
| ----- | ----------------------- | ---- | ------------------ |
| `GET` | `/api/v1/device/health` | 否   | 服务与协议版本探针 |
| `GET` | `/api/v1/device/status` | 是   | 当前展示数据       |

状态请求必须使用以下任一请求头；不接受 query string 中的 token：

```http
X-CodePulse-Device-Token: <device-token>
```

或：

```http
Authorization: Bearer <device-token>
```

验证示例（把主机地址换成电脑的局域网 IPv4）：

```bash
TOKEN="$(tr -d '\r\n' < ~/.codepulse/device-auth)"
curl http://192.168.1.20:17889/api/v1/device/health
curl -H "X-CodePulse-Device-Token: $TOKEN" \
  http://192.168.1.20:17889/api/v1/device/status
```

电脑防火墙必须允许 CodePulse 接收入站连接，且电脑与 ESP32 需要位于可互访的同一局域网。

## 3. 状态响应

响应编码为 UTF-8 JSON。字段始终存在；无数据使用 `null` 或空数组，不要求 ESP32
推断缺失字段。

```json
{
  "protocolVersion": 1,
  "mainState": "running",
  "activeAgent": "codex",
  "message": "运行 pnpm test",
  "agents": [
    {
      "type": "codex",
      "state": "tool_running",
      "project": "desktop",
      "model": "gpt-5.4",
      "activity": "运行 pnpm test",
      "needsAttention": false,
      "tokens": {
        "input": 1200,
        "cachedInput": 800,
        "output": 240,
        "reasoningOutput": null,
        "total": 1440,
        "contextUsedPercent": 38.5,
        "contextWindow": 258400,
        "contextStale": false,
        "contextCompressed": false,
        "accuracy": "exact"
      },
      "quotas": [
        {
          "id": "codex",
          "name": "Codex",
          "fiveHour": {
            "usedPercent": 23,
            "resetsAt": 1784066400,
            "windowMinutes": 300
          },
          "weekly": {
            "usedPercent": 41,
            "resetsAt": 1784498400,
            "windowMinutes": 10080
          }
        }
      ],
      "updatedAt": 1784062200123
    }
  ],
  "updatedAt": 1784062200123,
  "revision": "v1-5db1f203"
}
```

### 顶层字段

| 字段              | 说明                                                        |
| ----------------- | ----------------------------------------------------------- |
| `protocolVersion` | 当前固定为 `1`                                              |
| `revision`        | 展示相关内容的稳定指纹；只有时间戳变化时保持不变            |
| `mainState`       | 整体状态，见下方枚举                                        |
| `activeAgent`     | `codex`、`claude_code`、`grok` 或 `null`                    |
| `message`         | 最值得展示的短消息，最多 96 个 Unicode 字符                 |
| `agents`          | 每种 CLI 最多一条记录，固定按 Codex、Claude Code、Grok 排序 |
| `updatedAt`       | 最近事件时间，Unix epoch 毫秒；无事件时为 `0`               |

`mainState` 的合法值：

```text
idle | running | waiting_permission | done | error | stuck | usage_limited
```

`agents[].state` 的合法值：

```text
idle | prompt_submitted | thinking | tool_running |
waiting_permission | waiting_user_input | done | error |
timeout | usage_limited | cancelled
```

`project` 只包含目录末级名称，不会传输电脑上的绝对路径。token 数量与
`contextWindow` 单位为 token；百分比范围为 0–100。`quotas[].*.resetsAt`
统一为 Unix epoch **秒**，而两个 `updatedAt` 为 Unix epoch **毫秒**。
每个 Agent 最多返回 8 个额度桶。

## 4. 条件请求与水墨屏刷新

### 0.0.18：即时状态读取（2026-10-23）

`GET /api/v1/device/status` 新增可选请求头 `X-CodePulse-Wait-Ms: 1000`。
仅当 If-None-Match 仍匹配时挂起，最长 1000 ms；StatusHub 状态变化或桌面
保存设备配置时，立即重新投影，有新 revision 就提前返回 200。保持不变则到期
返回 304。该时间是空闲请求的最长保持时间，不是收到变化后的等待时间。
旧客户端不传此头时行为不变；认证、只读边界、v1 JSON 字段和 ETag 语义不变。
不回传设备传感器、屏幕状态或显示回执。非法等待值返回 400，同时最多 32 个
挂起读取，超出返回 503；断开与关闭服务会清理监听器／定时器。

0.0.18 设备连续读取，正常请求间只让出 100 ms 给系统与按键；不再每 30 秒
取数。已验证可用的备用地址也会缓存，避免重复 mDNS 查询的 3 秒开销；请求
失败、Wi-Fi 重连、USB 重新配网会使地址缓存失效。网络请求仍有 7 秒超时，
失败后 3 秒重试；无网络时无法承诺即时到达。主任务单独拥有网络及屏幕，
不启动第二个并发刷屏者。

收到数据后，待确认／待查看／异常／限额优先分类；普通状态、任务增删、标题、
可见额度和配置变化也立即符合刷新条件，取消原 60 秒状态稳定和 180 秒显示
间隔。正在刷屏时完成当前一轮，再取最新快照，不排队回放中间态。相同画面
不驱动屏幕；同状态下的工具详情变化不单独刷新，也不扩大额度更新范围。
短按同样取消 3 分钟等待。重要状态随同一张最新画面更新，不重新排列卡片。

温湿度仍每 30 秒采样；小于 1°C／5 个湿度百分点的变化不触发或扩大刷新。
大变化仍沿用 15 分钟辅助更新门槛，电量阈值仍为 10 个百分点；手动刷新可
带入当前读数。PAIR125、一次变更区域局刷、故障锁止和启动一次清洁全刷不变。
配置预览仍是目标画面，不是设备实时显示回执；旧固件仍遵守旧刷新节奏。

`200` 和 `304` 响应都带 `x-codepulse-local-time`，即电脑的本地时间（`2026-12-21T23:12:05.123`，不含时区），
供没有时钟的屏幕校时；旧固件忽略。

`200` 响应会带弱 ETag，例如：

```http
ETag: W/"v1-5db1f203"
```

ESP32 保存该值，并在下次请求发送：

```http
If-None-Match: W/"v1-5db1f203"
```

- `200`：解析 JSON；仅当 `revision` 改变时更新显示。
- `304`：展示内容未变化，不刷新水墨屏。
- `401`：设备 token 错误，保留旧画面并进入重新配置状态。
- 网络错误或 `5xx`：保留最后一次成功画面，稍后重试。

推荐在开机、功能键短按以及低频后台同步时请求。三色水墨屏刷新慢且有寿命限制，
不要因为单纯的时间戳变化触发刷新。

## 5. 兼容性规则

- 固件只接受自己支持的 `protocolVersion`；未知主版本应保留旧画面并提示升级。
- v1 后续只会新增可忽略字段，不会改变现有字段含义或单位。
- 破坏兼容性的字段、枚举或单位变更必须发布新的 `/api/v2/device/status`。
- token 不应写入日志、URL、崩溃报告或屏幕；建议保存在 ESP32 NVS 中。

## Shared HUD work presentation (additive v1 extension)

The unified host uses the retained HUD projection for both preview and LAN status. Optional thread level/unread/groupId and agent quotaSummary fields carry shared display semantics; legacy fields remain compatible. See [the implementation and firmware acceptance contract](WORK-PRESENTATION-HANDOFF.md). Old firmware ignores these fields; displaying their semantics requires an updated production renderer.

From firmware 0.0.32-cards the task screen draws each level in its own colour:

| Level              | Drawn as                                  |
| ------------------ | ----------------------------------------- |
| `action` / `fault` | red bar, red detail line, red filled pill |
| `notice`           | black bar, black filled pill              |
| `active`           | black-outlined pill                       |
| `quiet`            | plain text                                |

- One to three tasks use roomy two-line rows. Four to nine tasks use single-line rows with the title, agent and state.
- Quota appears only in the footer.
- The header shows only the brand; the "HUD" label is gone.
- Inversion swaps black and white; red stays red.
- Red needs a full panel refresh. While a red task is on screen, each change of the task screen is a full refresh.
  The existing 120-second red-entry cooldown still folds newly arriving red into black.

### Optional BW inversion (firmware 0.0.24+)

`display.inverted` is an optional boolean, default false. Old devices ignore it;
new devices reject non-boolean values. It complements the final 400×300 black
plane after rendering all work, quota and ambient content. The red plane and
refresh waveforms are unchanged. Both desktop previews use the same C renderer.
Concept cards, prompts, personal notes and imported images use the existing
`ambient` extension; images remain 384×208 MSB-first packed black bits (19,968
hex characters). No new image format or network access is required on the MCU.

### Explicit content display (firmware 0.0.25+)

`ambient.manual` is an optional boolean, default false. True denotes an explicit
user display action: a temporary display, or the screen the playlist pins in
single mode (a pet, the calendar or the todo list). It covers every task level,
including `action` and `fault` (firmware 0.0.75+; 0.0.25–0.0.74 let `action` and
`fault` preempt it), without changing any work/read state. Automatic content
continues to yield to notice/action/fault. On a connect-first build a manual card
may also start the deferred first panel refresh without a button press. The flag
is transient, never stored in the content library, and participates in the
response revision. Non-booleans are rejected by new firmware. Older firmware
ignores it and still suppresses content while review notices exist; update
firmware to enable the new behavior.

### Time of the user's display choice (connect-first firmware 0.0.82+)

`displayRequestedAt` is an optional top-level number: the Unix time in milliseconds at which
the user last chose what the screen shows or how it looks. It is absent until the first choice
after the desktop starts, and is part of `revision`. The firmware keeps at least 180 seconds
between automatic refreshes; a newer `displayRequestedAt` lets the next visible change through
at once. The exemption covers one refresh and expires after 60 seconds. Old firmware ignores it.

### Red ink for ambient images (firmware 0.0.27+)

`ambient.red` is an optional object that adds red to an ambient bitmap. The first
user is the pixel pet card (`pet:<pet>:<mood>:<YYYY-MM-DD>`); any bitmap card may use it.

```json
"red": { "x": 128, "y": 40, "w": 128, "h": 128, "hex": "…" }
```

- Coordinates are in the multimedia picture area (384×208, origin top left); on the
  device that is screen pixel (8+x, 60+y), the same as `imageHex` (32+y with the pet layout below).
- `x` and `w` are multiples of 8, `w ≥ 8`, `h ≥ 1`, `x + w ≤ 384`, `y + h ≤ 208`.
- `w * h / 8 ≤ 3072` bytes (a 128×128 rectangle is 2048 bytes).
- `hex` has exactly `w * h / 4` characters, row-major, MSB first, upper or lower
  case. A set bit is red pigment (as in `imageHex`, 1 means ink).
- Only a card that also carries `imageHex` may carry `red`.
- Where black and red are both 1 the pixel is black. The desktop never produces
  overlap; firmware still gives black priority.
- An invalid `red` (out of bounds, wrong length, no `imageHex`, wrong type) makes the
  firmware drop only `red` and show the card in black and white. The status must not
  fail to parse because of it, so a new optional field can never take a device offline.
  This is deliberately unlike `imageHex`, which still fails strictly.
- Older firmware ignores the unknown `red` field and shows the black part only.

Firmware behaviour. The ambient renderer draws the black image first, then paints red
where the red bit is 1 and the black bit is 0. With `display.inverted` only the
black/white pixels invert; red stays red and never produces a black-and-red-both-clear
encoding. A frame that has red, or follows a frame that had red, and whose picture
changed is shown with a full three-colour refresh (`epd_ssd1683_refresh`, real red
plane, about 16 s with visible flashing); log tag `red_full`, distinct from the boot
`clean_baseline`. Other changes keep the low-flicker PAIR partial refresh, which needs
the red plane to be all 0xFF. Cooldown: when less than 120 s have passed since the last
runtime full refresh, _entering_ a red frame (previous frame had no red) draws red pixels
as black through the partial refresh; _leaving or replacing_ a red frame always does a full
refresh regardless of the cooldown, because partial refresh cannot clear red. A refresh
failure follows the existing policy (mark faulted, power down safely). PAIR waveforms,
LUTs, boot clear, keys and power flow are unchanged.

Desktop side. `withAmbient` keeps the whole status within the MCU's 32,000 byte limit by
dropping `red` first (black-only still shows the picture) and only then the bitmap. A pet
card keeps a fixed id while shown, so a showing costs one full refresh in and one out; pets
follow the existing automatic-push pacing (interval, daily cap, quiet hours, idle only) and
manual display, and add no timed refreshes. The mood (sleepy, hungry, working, happy, idle)
is chosen from live status and local time when the card is built.

### Pet layout (firmware 0.0.28+)

`ambient.layout` is an optional string; `"pet"` is its bitmap-specific value. The desktop sets it on pixel
pet cards, and only sends it when the card also carries `imageHex`. It is part of the card
projection, so a change of layout changes the response revision. The firmware redraws a card only
when `ambient.id` changes, so for bitmap cards the desktop derives the id (still 24 hex characters)
from the card id together with the layout, `imageHex` and `red`: the same card with another
layout or picture is a new id, an identical one keeps its id. Cards without a bitmap keep the
plain hash of the card id unless they carry the calendar or life extensions below.

- A `"pet"` card with a bitmap is laid out as: picture 384×208 at screen pixel (8, 32) (`red`
  keeps picture-area coordinates and follows the same origin), a 1 px divider at y=243, `text`
  in 20px bold on one line (12px if it does not fit in 376 px), then `source` in 12px.
- A missing, `null`, other-string or non-string `layout`, or a card without `imageHex`, keeps
  the original layout (picture at (8, 60)). An invalid `layout` never fails the status, like `red`.
- Older firmware ignores the field and shows the original layout, so no version negotiation is
  needed.

The desktop clock (`clock:<style>:<minutes>:<local time>`) is also a `"pet"` layout card, so it needs
no firmware change: the time is the picture, `text` is the date and `source` the lunar date with the
update interval. The card changes once per interval (5, 10, 15, 30 or 60 minutes, never less because
each change is a full refresh and the panel needs 180 s between two), 19 s before the time it shows,
so that the refresh ends about on the mark. It follows the plugin switch `clockEnabled`.

### Calendar layout (firmware 0.0.29+)

`ambient.layout` also accepts `"calendar"`, which draws a month grid from the optional
`ambient.calendar` object. The desktop sends one such card per local day (`calendar:YYYY-MM-DD`,
`source` "日历"); it has no `imageHex` and no `red`.

```json
"ambient": {
  "id": "…24 hex…",
  "source": "日历",
  "text": "10月30日 周五 · 农历九月廿一 · 第44周",
  "layout": "calendar",
  "calendar": {
    "year": 2026, "month": 10, "today": 30, "first": 3, "days": 31,
    "lunar": "丙午年 九月廿一", "week": 44,
    "labels": ["国庆节", "廿二", "廿三", "…"],
    "flags": [7, 5, 5, "…"]
  }
}
```

- `year` 1900–2100; `month` 1–12; `days` 28–31 and equal to the number of days of that month;
  `first` 0–6 is the weekday of the 1st (0 = Monday, weeks start on Monday); `today` 0–31 (0 = today
  is not in this month); `week` 1–53 is the ISO week of today (of the 1st when `today` is 0).
- `lunar` is the header subtitle: the stem-branch year and today's lunar date, for example
  "丙午年 九月廿一" or "丙午年 闰六月初三"; at most 32 UTF-8 bytes.
- `labels[i]` is the small text under day i+1, at most four code points and at most 16 bytes of
  UTF-8 (four Han characters are 12 bytes), chosen by priority:
  statutory or traditional festival, then solar term, then the lunar day (the 1st of a lunar month
  shows the month name such as "十月" or "闰六月").
  The device font keeps native 12 px glyphs only for the characters the desktop calendar module
  can emit (every label, header and weekday from 1900 to 2100); any other character is drawn with
  the 14 px body glyph. When the module's names change, the firmware character set is regenerated.
- `flags[i]` is a bit set for day i+1: `1` red date number (Saturday, Sunday or an official day off;
  a make-up workday is not red even on a weekend), `2` red small text (festival or solar term),
  `4` official day off (the firmware shows it only through the red date number and draws no
  badge), `8` make-up workday ("班"). `4` and `8` never occur together; an official day off always
  also carries `1`. In the example, 1 October is a day off with a festival name (`1|2|4` = 7) and
  2 October is a day off with its lunar day (`1|4` = 5).
- `labels` and `flags` both have exactly `days` entries.
- An invalid `calendar` is dropped by the firmware, which then shows `text` as a plain text card; like
  `red`, it must never make the status fail to parse. Firmware older than 0.0.29 ignores `layout`
  and `calendar` and always shows `text` that way.

Desktop side. The card id changes every day, so the screen takes at most one three-colour full
refresh in and one out per day; there is no timed refresh. The projection id (24 hex characters) is
derived from the card id and the `calendar` JSON, so a holiday update that changes the grid is a new
id and identical content keeps its id; the object is part of the response revision. Within the
32,000 byte limit `withAmbient` drops the whole `layout`/`calendar` pair first, keeping the
one-line text under a new id, and only if even that does not fit keeps the plain work status. The
card follows the automatic-push pacing (interval, daily cap, quiet hours, idle only), can be shown by
hand, and is switched by the `calendarEnabled` setting (default true).

Holiday data. The grid marks statutory days off and make-up workdays from a table that is built in
for 2025 and 2026. While the calendar is enabled the desktop fetches
`https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/<year>.json` for the current year, and
from October for the next year (the announcement usually comes in early November; a miss only costs
that day's attempt), at most once per year per day (a failed attempt counts). A file is
used only if it parses as holiday-cn, declares the requested year and has at least one day of that
year; dates may also fall in 20–31 December before it or 1–10 January after it (a New Year break
can cross the year, e.g. `2023.json` lists 2022-12-31) and are filed under their own date. It then
replaces the built-in table for that year (other years are added) and is cached in the user data
directory as `calendar-holidays.json`. Any failure is silent and leaves the previous table.

### Life cards (firmware 0.0.30-life+)

Yuanbao cards retain `ambient.text` and `source` and add `layout: "life"` plus a bounded
`ambient.life` object. This is an additive v1 extension, not a bitmap. Old firmware's
unknown-layout branch ignores it and draws the unchanged text. New firmware drops an
invalid/future/partial life object and draws that same text. An invalid independent
`imageHex` remains a status error; life never bypasses image validation. Life does not
combine with bitmap or todo payloads.

```json
{
  "ambient": {
    "id": "…24 hex…",
    "source": "元宝搜索 · 腾讯自选股",
    "text": "苹果 AAPL.US 340.57 ↓1.18%（-4.06）交易中 · 高 343.78 低 339.61 · 10:24",
    "layout": "life",
    "life": {
      "v": 1,
      "kind": "stock",
      "name": "苹果",
      "symbol": "AAPL.US",
      "hero": "340.57",
      "direction": "down",
      "state": "open",
      "percent": "1.18%",
      "change": "-4.06",
      "low": "339.61",
      "high": "343.78",
      "open": "342.67",
      "previous": "344.63",
      "source": "腾讯自选股"
    }
  }
}
```

All listed keys for a kind are required; unavailable optional values use `""`, never
invented numbers. Only `tomorrow` and `range` may be absent. Version is exactly integer
`v: 1`. Unknown properties are ignored. Strings are UTF-8, contain no controls, and
are bounded by Unicode code points below (firmware reserves up to four bytes per
code point plus NUL). Numeric strings have at most 16 ASCII characters: optional
`+`/`-`, 1–10 integer digits, optional decimal point and 1–6 fractional digits.
Only percent fields may end in `%`. Required numbers may not be empty.

| kind      | Fields and limits                                                                                                                                                                                                                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `weather` | `icon` = sun/cloudsun/cloud/rain/snow/thunder/fog; `place` ≤20, `condition` 1–16, `wind` ≤24, `restriction` ≤16, `sunset` empty or valid HH:MM. Required numeric `low/high`; optional numeric `feels/humidity/air`. Optional `tomorrow` is a complete `{icon, low, high, condition}` using the same rules.           |
| `gold`    | Required numeric `hero`; `direction` = up/down/flat; optional numeric `percent/change/low/high/international/internationalPercent/brandPrice`; `brand` ≤12 and `source` ≤20.                                                                                                                                         |
| `stock`   | `name` ≤20; required `symbol` ≤16 (`[A-Z0-9]{1,10}.US/HK/SH/SZ`); required numeric `hero`; `direction` as above; `state` = open/closed/unknown; optional numeric `percent/change/low/high/open/previous`; `source` ≤20.                                                                                              |
| `tool`    | `icon` = codex/claude/tool; `name` 1–24; `date` ≤12; `source` ≤8; `command` ≤20 printable ASCII characters, empty when no actual command was found; `title` 1–48; `summary` ≤96. A missing command displays the actual title in its place, not a fabricated shell command.                                           |
| `news`    | `headlines` contains 1–4 `{title,source}` items; title 1–28, source ≤8. Desktop keeps only complete supported titles, then truncates. No placeholder headlines are inserted. The legacy text retains up to three titles.                                                                                             |
| `holiday` | `year` 1900–2100; `state` pending/published; `label` ≤12; `next` = `{name,date,days}` with name 1–12, real ISO Gregorian date (1900–2101), integer days 0–366. Optional published-only `range` = `{name,start,end,days}` with name 1–12, valid ISO dates and inclusive days 1–31 exactly equal to the date interval. |

Desktop `deviceLife()` checks the shape, normalizes every nested string with
`deviceText()`, and rejects unsupported code points against the checked-in 7,752-code
device character set. The firmware validates types, capacities, UTF-8, numbers, dates
and enums, and checks glyph coverage before drawing any life ink. Oversized hero
runs fall back atomically to text. Unknown objects never alter canonical tasks or
the applied playlist.

Published date ranges must belong to the notice's year; only a New Year break may
start in December of the previous year and end in January of the notice's year.
An otherwise valid date interval quoted as a historical example is not used.

The pending holiday row uses the China civil calendar (`Asia/Shanghai`), consistently
with holiday watch and pending-card IDs, to count down to the next fixed Gregorian
anchor (1 January, 1 May or 1 October, including today at zero days). It is **not** an
estimate of State Council leave dates. The desktop supplies the count; firmware
does not read a clock. For example, 3 November 2026 → 1 January 2027 is 59 days.
Both pending and published cards recompute the countdown at presentation time after
China midnight without requesting another search or extending the original expiry.
Pending card IDs also carry the China date; published life JSON changes the device
projection ID/revision while retaining the announced range. A published notice only supplies
`range` for the first parsed interval whose end is today or later in China; when all
intervals have passed, it shows the published notice and
the independently known fixed-holiday countdown. Media speculation remains pending.

The renderer preserves rows 0–30 and 263–299 (existing header/quota footer). It draws
native glyphs: from 0.0.31-font, ZhengGe16/Fusion12 Chinese, native Terminus
Latin/secondary digits up to 32px, and native Noto Sans Bold40/56/60 numeric heroes.
All production glyphs draw 1:1; there is no integer enlargement. Boxes, icon pixels
and fit/fallback guards remain shared. Red is firmware-drawn emphasis,
never a desktop-sent `red` bitmap; the 3,072
byte bitmap limit does not apply. Falling/closed stock cards are entirely black.
There is no black outline, grey, antialiasing, dithering or overlapping black/red
pigment. Existing inversion, attention priority, 120-second red-entry cooldown and
safe panel shutdown remain unchanged.

Gauge low/high labels draw validated strings verbatim, including precision and
trailing zeros (`0.385`, `375.200`). The seven holiday cells fill x=12..387 with six
four-pixel gaps and widths 50/50/50/51/50/50/51. Pre-market/after-market stocks use the
neutral `unknown` state, never the closed-market badge. Source humidity may include
a trailing `%`; desktop strips it before adding the display unit. Tool metadata is
entity-decoded, glyph-filtered and marked with `…` when truncated.

The 24-hex projection ID and response revision include the validated life JSON. At
the 32,000-byte response limit, desktop removes the entire `layout/life` pair first,
preserves text under its plain ID, then falls back to work only if text cannot fit.
The feature adds no device command, port, credentials or network fetch on firmware.

### Reading cards (firmware 0.0.32-cards+)

概念卡, 思考实验 and 科技热议 use the same `layout: "life"` envelope with three more
kinds. They keep `ambient.text`, so older firmware draws the plain text card, and new
firmware falls back to that text atomically for an invalid object, as for the other kinds.
Desktop sends each kind only with its own card kind (`concept`, `prompt`, `news`).

| kind      | Fields and limits (code points)                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `concept` | `subject` 1–6, `position` ≤9 (e.g. `3 / 24`), `term` 1–6, `english` ≤24, `definition` 1–44, `example` ≤44, `question` ≤20. All keys required; empty optional values are `""`.                          |
| `prompt`  | `tag` ≤6, `lead` ≤22, `question` an array of 1–2 lines of 1–11 characters, `follow` ≤23.                                                                                                               |
| `hn`      | `updated` ≤5 (`HH:MM`); `stories` holds 1–4 `{title,points,comments,site,age}`: title 1–120, integer `points`/`comments` 0–999999, `site` ≤32 (host name, `""` when none), `age` ≤8 (e.g. `3 小时前`). |

The concept `term` and the prompt `question` lines are drawn from a native 32px CJK strike:
Noto Sans SC Regular rendered at 32px with 8x supersampling, a 3/8px outline for a medium
weight and one 50% coverage threshold (`firmware/scripts/generate-card-hero.py`). It is not
an enlarged 16px face. It holds only the characters in
`firmware/fonts/sources/card-hero-charset.txt`, which covers every built-in line
(`tests/ambient-reading.test.ts` checks this). ASCII punctuation, which `deviceText()` sends
in place of full-width forms, is drawn with the strike's full-width glyph. A line with any
other character, or wider than 376px, is drawn in the native 16px face instead.

The Hacker News digest is one card for the four most-voted front-page stories of the last
24 hours with at least 100 points. Its card id depends only on which stories are in it, so
moving points refresh the device projection without counting as a new card.

### 0.0.26：设备展示减频与局部窗口候选

仍读取同一 v1 快照，不改变桌面/HUD 的任务、已读、保留或顺序语义。
设备上的活动子阶段使用稳定的“工作中”和中性说明，原始 thinking/tool_running
切换不独立驱动。新任务、完成未读、授权/补充输入/异常和解除提醒仍及时显示。
已知额度采用 120 秒的设备展示节奏；未知转已知和达到限额例外。
温湿度/电量继续阈值与 15 分钟限制，并避免在工作变化时将辅助区一起带入刷新。
相同 ambient ID 的有效停留期间冻结页眉和额度；宿主移除 ambient 后正常恢复工作。
预览仍表示目标像素，不模拟物理延迟或残影。

默认关闭的 `CODEPULSE_QUIET_RECT_TRIAL` 窄窗口实验只改变传输区域，保持所选
PAIR125/PAIR150 波形及单次驱动。配套固件 `7e3d9e6` 已合入独立固件主线；
原型已刷入 `0.0.26-region-pair150` 并确认开机联网，实际残影改善仍待实物验收。
两套桌面预览均为 `0.0.26-paced`，仅表示目标像素；版本对应、软件检查和实测范围见
[日常低干扰显示记录](QUIET-DISPLAY-2026-10-28.md)。

### Additive work voice output (source candidate, 2026-11-02)

Independent from assistant voice input/output, the optional host registers these
routes behind the existing device token guard. No status JSON or preview changes.

| Method / path                           | Result                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------- |
| GET /api/v1/device/work/voice           | `{announcement:null}` or `{announcement:{id:"UUID"}}`; requires X-CodePulse-Device-Id |
| GET /api/v1/device/work/voice/:id/audio | Binary PCM signed 16-bit LE, mono, 16000 Hz; x-codepulse-audio-rate:16000             |
| POST /api/v1/device/work/voice/:id/ack  | `{ok:true}` after successful playback; empty JSON body                                |

All responses are no-store. Audio is capped at 640000 bytes; queues retain at most
4 batches for 120 seconds, with at most 16 devices and 3 audio attempts per device.
Resolved, disabled or expired alerts cannot be fetched (410). Clients must claim
before fetching and acknowledge only after successful playback; repeat an ACK for
the last played ID without playing again. Older hosts return 404 and older firmware
does not call these routes. The source implementation requires verified audio-board
configuration to run; compile-only images cannot drive audio GPIOs. No microphone,
cloud key, assistant voice opt-in or additional port is required. The current local
TTS adapter requires a Windows host with a matching system voice; hardware listening
acceptance remains pending. See [work voice](WORK-VOICE-AND-STATES.md).
