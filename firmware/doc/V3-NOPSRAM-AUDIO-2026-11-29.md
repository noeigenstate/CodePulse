# V3 主板关闭 PSRAM + 扬声器静音与播放实测记录（0.0.69-v3-nopsram-audio）

日期：2026-11-29  
硬件修订：`hardware/main-board/v3`（ESP32-S3-WROOM-1-N16R8 + WFT0420CZ15 + MAX98357A）  
固件版本：`0.0.69-v3-nopsram-audio`（基于 `0.0.68-status-red-crisp` 的 `.67 A` 动态三色刷新）

## 1. 现象与根因

在实装扬声器（`H4`）的 V3 主板上运行默认启用 Octal PSRAM（`CONFIG_SPIRAM=y`）的固件时，扬声器持续发出明显的“椒盐尖刺噪声”。

核对 `hardware/main-board/v3` 原理图与 `ESP32-S3-WROOM-1-N16R8` 模组引脚定义：

- `U6`（`MAX98357A`）连接至：`AMP_EN = GPIO35`、`I2S_SPK_DIN = GPIO36`、`I2S_BCLK = GPIO37`、`I2S_WS = GPIO38`。
- `ESP32-S3-WROOM-1-N16R8` 内部 8 MiB Octal PSRAM 复用 `GPIO35 / GPIO36 / GPIO37`（`SPIIO6 / SPIIO7 / SPIDQS`），而内部 16 MiB Flash 为 Quad SPI（仅占 `GPIO26..32`）。
- 开启 `CONFIG_SPIRAM=y` 时，80 MHz PSRAM 总线波形会直接串入 `MAX98357A` 的使能端与 I²S 引脚，触发持续爆音。

## 2. 软件绕过方案（默认构建不受影响）

在不改旧板默认配置、不修改 `display_text.c` / `display_font_data.h`（保证桌面同源预览 76 个文件哈希完全一致）的前提下，新增可选配置 `CODEPULSE_V3_NO_PSRAM_AUDIO=ON`：

1. **关闭 Octal PSRAM**：新增 `firmware/sdkconfig.defaults.v3nopsram`（`CONFIG_SPIRAM=n`），释放 `GPIO35/36/37`；采用 `partitions.audio.csv`（2 MiB `factory` 分区位于 `0x10000`，`0x9000` NVS 偏移与大小保持不变）。
2. **Flash-XIP 字库**：新增 `firmware/scripts/extract-font-atlas.py`，在构建目录内解压只读字库图集为 `font_atlas.bin`（`567,665` B）并通过 `target_add_binary_data(... BINARY)` 嵌入 `.rodata`，启动时直接指向 Flash XIP 地址，0 字节 SRAM/PSRAM 占用。
3. **启动早期静音与引脚策略**：`app_main.c` 在 `board_power_hold_early()` 后立即将 `GPIO35`（`AMP_EN`）设为输出低电平；`audio_pin_policy.c` 仅在 `CODEPULSE_V3_NO_PSRAM_AUDIO && !CONFIG_SPIRAM` 时放行 `GPIO35..37`（仍禁止 `GPIO22..34`）。
4. **扬声器就绪提示音**：`codepulse_audio.c` 在该模式下初始化 I²S 后轻柔播放 2 声提示音（`C5 → G5`），播完立即关闭功放与 I²S TX 通道，并将 `desk_audio` 任务栈缩减至 `10240` B。

## 3. 复现构建命令

```powershell
# 需先激活 ESP-IDF 6.0.1（例如 firmware/scripts/idf-env.ps1）
idf.py -C firmware -B .tmpshots/b/v3nopsram `
  -D "SDKCONFIG_DEFAULTS=sdkconfig.defaults;sdkconfig.defaults.v3nopsram" `
  -D CODEPULSE_QUIET_PAIR150_TRIAL=ON `
  -D CODEPULSE_QUIET_RECT_TRIAL=ON `
  -D CODEPULSE_QUIET_RED_CRISP_TRIAL=ON `
  -D CODEPULSE_AUDIO_ENABLED=ON `
  -D CODEPULSE_V3_NO_PSRAM_AUDIO=ON `
  -D CODEPULSE_AUDIO_AMP_EN=35 `
  -D CODEPULSE_AUDIO_DOUT=36 `
  -D CODEPULSE_AUDIO_BCLK=37 `
  -D CODEPULSE_AUDIO_WS=38 `
  build
```

> 注意：因 `partitions.audio.csv` 将 `factory` 应用分区扩展为 2 MiB，首次从 `1.5 MiB` 单分区切换时需同步刷写 `0x8000` 分区表与 `0x10000` 应用镜像（保留 `0x9000` NVS）。禁止自动刷写，须在当次实体长按电源键确认后手工执行。

## 4. 验证记录

- **镜像产物（ESP-IDF 6.0.1 / esp32s3）**：
  - `codepulse_bringup.bin`：`1,749,680` B（`0x1ab2b0`，2 MiB 分区余量 `17%`），SHA-256 `c9c1dd88397f41c5cfe6bb90feafec9e9bbd370dd4597233b961626f34fbb6c5`
  - `partition-table.bin`：`3,072` B，SHA-256 `5e71c3c890e04714daa03b21a0d23953a2dadf9fdf15eec02b886f7b6e9f8c81`
  - 静态 DIRAM 占用：`200,659 / 341,760` B（`58.71%`）
- **主机自动化检查**：
  - `node scripts/check-firmware-preview.mjs --require-components`：通过（76 source hashes）
  - `firmware/scripts/test-audio.ps1`：通过
  - `firmware/scripts/test-host.ps1`：通过
  - `python -m unittest discover -s firmware/tests/red-lab -p "test_*.py"`：24 tests OK
- **V3 实机验收**：
  - 烧录与哈希校验通过（`0x8000` + `0x10000`），断电重启正常开机；
  - 开机、墨水屏刷新、Wi-Fi 通信全过程椒盐尖刺噪声彻底消除；
  - `MAX98357A` 真实扬声器正常发声并自动静音；
  - Wi-Fi 配网与桌面端实时同步连接成功。

## 5. 已知边界与下版硬件建议

- 当前无 PSRAM 模式仅支持扬声器输出，明确禁止 `CODEPULSE_AUDIO_INPUT_ENABLED=ON`（麦克风 25 秒 800 KB 录音缓冲仍依赖 PSRAM）。
- 后续主板修订（V4+）建议将 `MAX98357A` 移离 `GPIO35/36/37`（例如改用未与 Octal PSRAM/Flash 冲突的空闲 GPIO），以便同时恢复 8 MiB PSRAM 与麦克风录音能力。
