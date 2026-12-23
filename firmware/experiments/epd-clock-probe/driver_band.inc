/* Included inside epd_ssd1683.c only for the clock probe build. The command
 * order is the one confirmed on Board1 by epd-window-probe: full width, gates
 * scanned only inside the band, OTP waveform. */
#include "clock_probe.h"

void epd_clock_select_shake(bool longer) {
  s_shake_profile = longer ? SHAKE_LONG : SHAKE_SHORT;
}

esp_err_t epd_clock_band_refresh(const epd_canvas_t *canvas, unsigned y, unsigned height,
                                 uint32_t *duration_ms) {
  /* R90 requires VRED > VRST, hence at least two rows. */
  if (!canvas || !canvas->black || !canvas->red || !duration_ms || height < 2 ||
      y >= BOARD_EPD_HEIGHT || height > BOARD_EPD_HEIGHT - y)
    return ESP_ERR_INVALID_ARG;
  if (!s_spi) return ESP_ERR_INVALID_STATE;
  /* The reset below drops the session the fast waveform depends on. */
  s_epd_baseline_valid = false;
  const unsigned end_x = BOARD_EPD_WIDTH - 1u, end_y = y + height - 1u;
  const uint8_t window[] = {0, 0, (uint8_t)(end_x >> 8), (uint8_t)end_x,
                            (uint8_t)(y >> 8), (uint8_t)y,
                            (uint8_t)(end_y >> 8), (uint8_t)end_y, 0};
  const size_t offset = y * (BOARD_EPD_WIDTH / 8u), length = height * (BOARD_EPD_WIDTH / 8u);
  const int64_t start = esp_timer_get_time();
  bool window_entered = false;
  esp_err_t err = epd_panel_wake_and_configure();
  if (err == ESP_OK) {
    err = epd_command(0x91);
    window_entered = err == ESP_OK;
  }
  if (err == ESP_OK) err = epd_command_data(0x90, window, sizeof(window));
  if (err == ESP_OK) err = epd_command_data(0x10, canvas->black + offset, length);
  if (err == ESP_OK) err = epd_command_data(0x13, canvas->red + offset, length);
  if (err == ESP_OK) err = epd_command(0x12);
  if (err == ESP_OK) {
    refresh_busy_trace_t busy = {0};
    vTaskDelay(pdMS_TO_TICKS(100));
    err = epd_poll_refresh(EPD_BUSY_TIMEOUT_MS, &busy);
  }
  /* No window command while BUSY is asserted. */
  if (window_entered && gpio_get_level(PIN_EPD_BUSY) != 0) {
    const esp_err_t exit_err = epd_command(0x92);
    if (err == ESP_OK) err = exit_err;
  }
  const esp_err_t off_err = epd_power_off();
  if (err == ESP_OK) err = off_err;
  *duration_ms = (uint32_t)((esp_timer_get_time() - start) / 1000);
  return err;
}
