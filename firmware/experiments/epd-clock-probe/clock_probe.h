#pragma once
/* Partial-refresh test: a wall clock whose changed digits are redrawn once a
 * minute with the fast black/white waveform. Pure logic; the caller owns the
 * network, the buttons and the shutdown after a fault. */
#include "epd_quiet.h"
#include <stdbool.h>
#include <stdint.h>

typedef enum { CLOCK_PROBE_IDLE, CLOCK_PROBE_PARTIAL, CLOCK_PROBE_FULL } clock_probe_action_t;

/* How the changed digits are redrawn. The shaking modes drive every pixel of
 * the digit's cell, not only the changed ones. */
typedef enum {
  CLOCK_MODE_SHAKE_SHORT,
  CLOCK_MODE_SHAKE_LONG,
  CLOCK_MODE_OFFICIAL, /* the official waveform on the band of all digits */
  CLOCK_MODE_COUNT,
} clock_probe_mode_t;

typedef struct {
  bool shown, faulted;
  int64_t minute;    /* local minutes since 1970 on the panel */
  unsigned partials; /* partial refreshes since the last full one */
  clock_probe_mode_t mode;
  uint8_t claimed[EPD_CANVAS_BUFFER_SIZE]; /* OLD image handed to the fast waveform */
} clock_probe_t;

/* "YYYY-MM-DDTHH:MM:SS.mmm" in the desktop's local time -> local ms since 1970. */
bool clock_probe_parse(const char *text, int64_t *local_ms);
void clock_probe_render(epd_canvas_t *canvas, int64_t minute, clock_probe_mode_t mode);
/* Selects the waveform of the next epd_quiet_refresh in this build. */
void epd_clock_select_shake(bool longer);
/* Refreshes the rows [y, y+height) over the full width with the official
 * waveform. The fast waveform needs a new full refresh afterwards. */
esp_err_t epd_clock_band_refresh(const epd_canvas_t *canvas, unsigned y, unsigned height,
                                 uint32_t *duration_ms);
/* Draws only when the minute changed or `force` is set. The first frame, a
 * forced one and the first of each hour are official full refreshes. A forced
 * one also selects the next mode. */
esp_err_t clock_probe_step(clock_probe_t *clock, epd_canvas_t *canvas, int64_t local_ms,
                           bool force, clock_probe_action_t *action, unsigned *y,
                           unsigned *height, epd_quiet_metrics_t *metrics);
