#pragma once
#include "codepulse_ui.h"
#include "epd_quiet.h"

#define CODEPULSE_RED_FULL_COOLDOWN_MS 120000
/* Official 4.2" (B) guidance: refresh fully at least once every 24 hours. */
#define CODEPULSE_CLEAN_REFRESH_MS (24LL * 60 * 60 * 1000)
/* Changed pixels from which an update uses the official full refresh. Only
 * that waveform erases the old picture and shows true red; device photos of
 * the fast waveforms showed ghosting and grey red. The connect-first product
 * build therefore never uses a fast waveform: one changed pixel is enough.
 * Other builds switch at 10% of the 400x300 panel. */
#if defined(CODEPULSE_CONNECT_FIRST) && CODEPULSE_CONNECT_FIRST
#define CODEPULSE_FULL_REFRESH_PIXELS 1u
#else
#define CODEPULSE_FULL_REFRESH_PIXELS 12000u
#endif

typedef struct {
  bool initialized;
  bool faulted;
  /* Set by the caller: the next update is a full refresh even when unchanged. */
  bool force_full;
  bool previous_has_red, has_runtime_full;
  uint32_t red_checksum;
  int64_t last_full_ms;
  /* Last official OTP full refresh; the panel maker asks for one every 24 h. */
  int64_t last_clean_ms;
  uint8_t previous[EPD_CANVAS_BUFFER_SIZE];
#if defined(CODEPULSE_QUIET_RED_CRISP_TRIAL) && CODEPULSE_QUIET_RED_CRISP_TRIAL
  uint8_t previous_red[EPD_CANVAS_BUFFER_SIZE];
#endif
} quiet_dashboard_t;

typedef struct {
  bool full, changed, red_full;
  bool content_full; /* full refresh chosen because enough pixels changed */
#if defined(CODEPULSE_QUIET_RED_CRISP_TRIAL) && CODEPULSE_QUIET_RED_CRISP_TRIAL
  bool red_crisp;
#endif
  unsigned y, height;
  epd_quiet_metrics_t timing;
} quiet_dashboard_result_t;

void quiet_dashboard_render(epd_canvas_t *canvas, const codepulse_ui_model_t *model);
/* A failed transfer invalidates optical history and latches a fault. It never
 * retries or silently falls back to a full refresh. Reboot is the clean path. */
esp_err_t quiet_dashboard_update(quiet_dashboard_t *state, epd_canvas_t *canvas,
    const codepulse_ui_model_t *model, int64_t now_ms, quiet_dashboard_result_t *result);
