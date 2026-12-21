#pragma once
#include "codepulse_ui.h"
#include "epd_quiet.h"

#define CODEPULSE_RED_FULL_COOLDOWN_MS 120000
/* Official 4.2" (B) guidance: refresh fully at least once every 24 hours. */
#define CODEPULSE_CLEAN_REFRESH_MS (24LL * 60 * 60 * 1000)
/* At least 10% of the 400x300 pixels changed: the picture was replaced (for
 * example work screen -> pet). Only the official full refresh erases the old
 * picture and shows true red; device photos of the fast waveforms showed
 * ghosting and grey red. */
#define CODEPULSE_SCENE_CHANGE_PIXELS 12000u

typedef struct {
  bool initialized;
  bool faulted;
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
  bool scene; /* full refresh chosen because the picture changed as a whole */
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
