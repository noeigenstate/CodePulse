#include "clock_probe.h"

#include <stdio.h>
#include <string.h>

#include "display_text.h"

#define DIGIT_WIDTH 78
#define DIGIT_HEIGHT 150
#define DIGIT_STROKE 16
#define DIGIT_TOP 56
#define MINUTES_PER_DAY 1440
/* White margin around the digits, so a cell border never touches a stroke. */
#define CELL_TOP (DIGIT_TOP - 6)
#define CELL_HEIGHT (DIGIT_HEIGHT + 12)
#define ROW_BYTES (BOARD_EPD_WIDTH / 8u)

/* Byte columns [first, end) of each digit's cell; the colon stays outside. */
static const uint8_t s_cells[4][2] = {{1, 12}, {12, 24}, {26, 38}, {38, 49}};

/* Proleptic Gregorian day number, 1970-01-01 = 0. */
static int64_t days_from_date(int year, unsigned month, unsigned day) {
  year -= month <= 2;
  const int era = year / 400;
  const unsigned yoe = (unsigned)(year - era * 400);
  const unsigned doy = (153u * (month > 2 ? month - 3u : month + 9u) + 2u) / 5u + day - 1u;
  return (int64_t)era * 146097 + (int64_t)(yoe * 365u + yoe / 4u - yoe / 100u + doy) - 719468;
}

static void date_from_days(int64_t days, int *year, unsigned *month, unsigned *day) {
  days += 719468;
  const int64_t era = days / 146097;
  const unsigned doe = (unsigned)(days - era * 146097);
  const unsigned yoe = (doe - doe / 1460u + doe / 36524u - doe / 146096u) / 365u;
  const unsigned doy = doe - (365u * yoe + yoe / 4u - yoe / 100u);
  const unsigned mp = (5u * doy + 2u) / 153u;
  *day = doy - (153u * mp + 2u) / 5u + 1u;
  *month = mp < 10u ? mp + 3u : mp - 9u;
  *year = (int)(yoe + (unsigned)(era * 400)) + (*month <= 2u);
}

static bool number(const char *text, unsigned length, unsigned *out) {
  unsigned value = 0;
  for (unsigned i = 0; i < length; ++i) {
    if (text[i] < '0' || text[i] > '9') return false;
    value = value * 10u + (unsigned)(text[i] - '0');
  }
  *out = value;
  return true;
}

bool clock_probe_parse(const char *text, int64_t *local_ms) {
  unsigned year, month, day, hour, minute, second, ms;
  if (!text || !local_ms || strlen(text) != 23 || text[4] != '-' || text[7] != '-' ||
      text[10] != 'T' || text[13] != ':' || text[16] != ':' || text[19] != '.' ||
      !number(text, 4, &year) || !number(text + 5, 2, &month) || !number(text + 8, 2, &day) ||
      !number(text + 11, 2, &hour) || !number(text + 14, 2, &minute) ||
      !number(text + 17, 2, &second) || !number(text + 20, 3, &ms) ||
      year < 2020 || month < 1 || month > 12 || day < 1 || day > 31 ||
      hour > 23 || minute > 59 || second > 59)
    return false;
  const int64_t days = days_from_date((int)year, month, day);
  int check_year;
  unsigned check_month, check_day;
  date_from_days(days, &check_year, &check_month, &check_day);
  if (check_month != month || check_day != day) return false; /* e.g. 02-30 */
  *local_ms = ((days * MINUTES_PER_DAY + hour * 60 + minute) * 60 + second) * 1000 + ms;
  return true;
}

static void draw_digit(epd_canvas_t *c, int x, unsigned value) {
  /* Bits: top, upper right, lower right, bottom, lower left, upper left, middle. */
  static const uint8_t segments[10] = {0x3F, 0x06, 0x5B, 0x4F, 0x66, 0x6D, 0x7D, 0x07, 0x7F, 0x6F};
  const uint8_t s = segments[value % 10u];
  const int w = DIGIT_WIDTH, t = DIGIT_STROKE, half = (DIGIT_HEIGHT + DIGIT_STROKE) / 2;
  const int y = DIGIT_TOP, low = y + DIGIT_HEIGHT - half, bottom = y + DIGIT_HEIGHT - t;
  if (s & 0x01) epd_canvas_fill_rect(c, x, y, w, t, EPD_COLOR_BLACK);
  if (s & 0x02) epd_canvas_fill_rect(c, x + w - t, y, t, half, EPD_COLOR_BLACK);
  if (s & 0x04) epd_canvas_fill_rect(c, x + w - t, low, t, half, EPD_COLOR_BLACK);
  if (s & 0x08) epd_canvas_fill_rect(c, x, bottom, w, t, EPD_COLOR_BLACK);
  if (s & 0x10) epd_canvas_fill_rect(c, x, low, t, half, EPD_COLOR_BLACK);
  if (s & 0x20) epd_canvas_fill_rect(c, x, y, t, half, EPD_COLOR_BLACK);
  if (s & 0x40) epd_canvas_fill_rect(c, x, low, w, t, EPD_COLOR_BLACK);
}

void clock_probe_render(epd_canvas_t *canvas, int64_t minute, clock_probe_mode_t mode) {
  static const char *const weekdays[7] = {"星期四", "星期五", "星期六", "星期日",
                                          "星期一", "星期二", "星期三"};
  const int64_t days = minute / MINUTES_PER_DAY;
  const unsigned of_day = (unsigned)(minute % MINUTES_PER_DAY);
  int year;
  unsigned month, day;
  date_from_days(days, &year, &month, &day);
  char date[32], title[40];
  snprintf(date, sizeof(date), "%04d-%02u-%02u", year, month, day);
  static const char *const modes[CLOCK_MODE_COUNT] = {"短抖动", "长抖动", "官方"};
  snprintf(title, sizeof(title), "局部刷新 %s", modes[mode]);

  epd_canvas_clear(canvas, EPD_COLOR_WHITE);
  display_font_run(canvas, DISPLAY_TITLE, 200, 34, title, DISPLAY_CENTER, EPD_COLOR_BLACK);
  draw_digit(canvas, 14, of_day / 600u);
  draw_digit(canvas, 104, of_day / 60u % 10u);
  epd_canvas_fill_rect(canvas, 192, DIGIT_TOP + 42, 16, 16, EPD_COLOR_BLACK);
  epd_canvas_fill_rect(canvas, 192, DIGIT_TOP + 92, 16, 16, EPD_COLOR_BLACK);
  draw_digit(canvas, 218, of_day % 60u / 10u);
  draw_digit(canvas, 308, of_day % 10u);
  display_font_run(canvas, DISPLAY_DATE, 200, 250, date, DISPLAY_CENTER, EPD_COLOR_BLACK);
  display_font_run(canvas, DISPLAY_TITLE, 200, 280, weekdays[days % 7], DISPLAY_CENTER, EPD_COLOR_BLACK);
}

static unsigned digit_at(int64_t minute, unsigned index) {
  const unsigned of_day = (unsigned)(minute % MINUTES_PER_DAY);
  const unsigned digits[4] = {of_day / 600u, of_day / 60u % 10u, of_day % 60u / 10u, of_day % 10u};
  return digits[index];
}

/* The waveform drives a pixel only when OLD and NEW differ. Claiming the
 * opposite color as OLD inside the cells drives every pixel there. */
static esp_err_t refresh_cells(clock_probe_t *clock, const epd_canvas_t *canvas, int64_t minute,
                               epd_quiet_metrics_t *metrics) {
  memcpy(clock->claimed, canvas->black, sizeof(clock->claimed));
  for (unsigned i = 0; i < 4; ++i) {
    if (digit_at(clock->minute, i) == digit_at(minute, i)) continue;
    for (unsigned row = CELL_TOP; row < CELL_TOP + CELL_HEIGHT; ++row)
      for (unsigned col = s_cells[i][0]; col < s_cells[i][1]; ++col) {
        uint8_t *const byte = &clock->claimed[row * ROW_BYTES + col];
        *byte = (uint8_t)~*byte;
      }
  }
  epd_clock_select_shake(clock->mode == CLOCK_MODE_SHAKE_LONG);
  return epd_quiet_refresh(canvas, clock->claimed, sizeof(clock->claimed), CELL_TOP, CELL_HEIGHT,
                           metrics);
}

esp_err_t clock_probe_step(clock_probe_t *clock, epd_canvas_t *canvas, int64_t local_ms,
                           bool force, clock_probe_action_t *action, unsigned *y,
                           unsigned *height, epd_quiet_metrics_t *metrics) {
  if (!clock || !canvas || !canvas->black || !canvas->red || local_ms < 0 || !action || !y ||
      !height || !metrics || (unsigned)clock->mode >= CLOCK_MODE_COUNT)
    return ESP_ERR_INVALID_ARG;
  *action = CLOCK_PROBE_IDLE;
  *y = *height = 0;
  memset(metrics, 0, sizeof(*metrics));
  if (clock->faulted) return ESP_ERR_INVALID_STATE;
  const int64_t minute = local_ms / 60000;
  /* A resync may move the clock back across the boundary it just passed. */
  if (clock->shown && !force && (minute == clock->minute || minute == clock->minute - 1))
    return ESP_OK;

  if (clock->shown && force)
    clock->mode = (clock_probe_mode_t)((clock->mode + 1) % CLOCK_MODE_COUNT);
  clock_probe_render(canvas, minute, clock->mode);
  esp_err_t err;
  if (!clock->shown || force || minute / 60 != clock->minute / 60) {
    *action = CLOCK_PROBE_FULL;
    *height = BOARD_EPD_HEIGHT;
    err = epd_ssd1683_refresh(canvas, &metrics->total_ms);
  } else {
    *action = CLOCK_PROBE_PARTIAL;
    *y = CELL_TOP;
    *height = CELL_HEIGHT;
    if (clock->mode == CLOCK_MODE_OFFICIAL) {
      metrics->width = BOARD_EPD_WIDTH;
      err = epd_clock_band_refresh(canvas, CELL_TOP, CELL_HEIGHT, &metrics->total_ms);
    } else {
      err = refresh_cells(clock, canvas, minute, metrics);
    }
  }
  if (err != ESP_OK) {
    clock->faulted = true; /* The panel content is unknown: never retry on it. */
    return err;
  }
  clock->partials = *action == CLOCK_PROBE_FULL ? 0 : clock->partials + 1u;
  clock->minute = minute;
  clock->shown = true;
  return ESP_OK;
}
