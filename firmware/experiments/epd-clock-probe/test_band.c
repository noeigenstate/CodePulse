#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#include "../../tests/test_check.h"
#include "epd_canvas.h"
#include "esp_err.h"

#define EPD_BUSY_TIMEOUT_MS 30000
#define pdMS_TO_TICKS(n) (n)
typedef struct { unsigned samples; int first_low_ms; unsigned last_sample_ms; int last_level; } refresh_busy_trace_t;
typedef enum { SHAKE_SHORT, SHAKE_LONG } shake_profile_t;
static shake_profile_t s_shake_profile;
static void *s_spi = (void *)1;
static bool s_epd_baseline_valid, wake_fails, wait_fails, off_fails, panel_busy;
static int calls, fail_call, off_calls, exit_calls, refresh_calls;
static unsigned want_y, want_height;
static uint8_t black[EPD_CANVAS_BUFFER_SIZE], red[EPD_CANVAS_BUFFER_SIZE];
static esp_err_t epd_panel_wake_and_configure(void) { return wake_fails ? ESP_FAIL : ESP_OK; }
static esp_err_t epd_command(uint8_t command) {
  static const uint8_t order[] = {0x91, 0x90, 0x10, 0x13, 0x12, 0x92};
  CHECK(calls >= 6 || fail_call || wait_fails || command == order[calls]);
  ++calls;
  if (command == 0x12) ++refresh_calls;
  if (command == 0x92) { CHECK(!panel_busy); ++exit_calls; }
  return calls == fail_call ? ESP_FAIL : ESP_OK;
}
static esp_err_t epd_command_data(uint8_t command, const uint8_t *p, size_t n) {
  if (command == 0x90) {
    CHECK(n == 9 && p[0] == 0 && p[1] == 0 && p[2] * 256u + p[3] == 399 && p[8] == 0);
    CHECK(p[4] * 256u + p[5] == want_y && p[6] * 256u + p[7] == want_y + want_height - 1);
  } else {
    CHECK(command == 0x10 || command == 0x13);
    CHECK(p == (command == 0x10 ? black : red) + want_y * 50u && n == want_height * 50u);
  }
  return epd_command(command);
}
static int gpio_get_level(int pin) { CHECK(pin == PIN_EPD_BUSY); return !panel_busy; }
static void vTaskDelay(int ticks) { CHECK(ticks == 100); }
static int64_t esp_timer_get_time(void) { static int64_t t; return t += 1000; }
static esp_err_t epd_poll_refresh(uint32_t timeout, refresh_busy_trace_t *trace) {
  CHECK(timeout == 30000 && trace);
  if (wait_fails) { panel_busy = true; return ESP_FAIL; }
  return ESP_OK;
}
static esp_err_t epd_power_off(void) { ++off_calls; return off_fails || panel_busy ? ESP_FAIL : ESP_OK; }

/* Compile the driver itself, not a copy of it. */
#include "driver_band.inc"

static void reset(void) {
  calls = fail_call = off_calls = exit_calls = refresh_calls = 0;
  wake_fails = wait_fails = off_fails = panel_busy = false;
  s_epd_baseline_valid = true;
}
int main(void) {
  const epd_canvas_t canvas = {.black = black, .red = red};
  uint32_t ms = 0;
  epd_clock_select_shake(true);
  CHECK(s_shake_profile == SHAKE_LONG);
  epd_clock_select_shake(false);
  CHECK(s_shake_profile == SHAKE_SHORT);
  reset();
  CHECK(epd_clock_band_refresh(NULL, 50, 162, &ms) == ESP_ERR_INVALID_ARG);
  CHECK(epd_clock_band_refresh(&canvas, 50, 162, NULL) == ESP_ERR_INVALID_ARG);
  CHECK(epd_clock_band_refresh(&canvas, 50, 1, &ms) == ESP_ERR_INVALID_ARG);
  CHECK(epd_clock_band_refresh(&canvas, 300, 2, &ms) == ESP_ERR_INVALID_ARG);
  CHECK(epd_clock_band_refresh(&canvas, 200, 101, &ms) == ESP_ERR_INVALID_ARG);
  s_spi = NULL;
  CHECK(epd_clock_band_refresh(&canvas, 50, 162, &ms) == ESP_ERR_INVALID_STATE);
  s_spi = (void *)1;
  CHECK(calls == 0 && off_calls == 0 && s_epd_baseline_valid);
  static const unsigned bands[][2] = {{50, 162}, {0, 300}, {298, 2}};
  for (unsigned i = 0; i < 3; ++i) {
    reset();
    want_y = bands[i][0]; want_height = bands[i][1];
    CHECK(epd_clock_band_refresh(&canvas, want_y, want_height, &ms) == ESP_OK && ms > 0);
    CHECK(refresh_calls == 1 && exit_calls == 1 && off_calls == 1 && !s_epd_baseline_valid);
  }
  want_y = 50; want_height = 162;
  for (int failure = 1; failure <= 6; ++failure) {
    reset(); fail_call = failure;
    CHECK(epd_clock_band_refresh(&canvas, 50, 162, &ms) == ESP_FAIL);
    CHECK(off_calls == 1 && refresh_calls == (failure >= 5) && !s_epd_baseline_valid);
  }
  reset(); wake_fails = true;
  CHECK(epd_clock_band_refresh(&canvas, 50, 162, &ms) == ESP_FAIL && calls == 0 && off_calls == 1);
  reset(); wait_fails = true;
  CHECK(epd_clock_band_refresh(&canvas, 50, 162, &ms) == ESP_FAIL && exit_calls == 0 && off_calls == 1);
  reset(); off_fails = true;
  CHECK(epd_clock_band_refresh(&canvas, 50, 162, &ms) == ESP_FAIL && off_calls == 1);
  puts("PASS: clock band: command order, geometry, single trigger, failure shutdown");
  return 0;
}
