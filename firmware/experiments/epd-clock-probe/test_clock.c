#include <stdio.h>
#include <string.h>

#include "../../tests/test_check.h"
#include "clock_probe.h"
#include "display_text.h"
#include "shake_lut.h"

static uint8_t black[EPD_CANVAS_BUFFER_SIZE], red[EPD_CANVAS_BUFFER_SIZE], panel[EPD_CANVAS_BUFFER_SIZE];
static unsigned fulls, partials;
static bool fail_next;

esp_err_t epd_ssd1683_refresh(const epd_canvas_t *c, uint32_t *ms) {
  ++fulls;
  if (fail_next) return ESP_FAIL;
  memcpy(panel, c->black, sizeof(panel));
  *ms = 17680;
  return ESP_OK;
}
/* Byte column and row of the digit cells; everything else must never change. */
static bool in_cells(size_t i) {
  const unsigned row = (unsigned)(i / 50u), col = (unsigned)(i % 50u);
  return row >= 50 && row < 212 && ((col >= 1 && col < 24) || (col >= 26 && col < 49));
}
static unsigned driven;
static bool shake_long;
void epd_clock_select_shake(bool longer) { shake_long = longer; }
esp_err_t epd_quiet_refresh(const epd_canvas_t *c, const uint8_t *previous, size_t size, unsigned y,
                            unsigned height, epd_quiet_metrics_t *m) {
  ++partials;
  CHECK(size == sizeof(panel) && previous != c->black && y == 50 && height == 162);
  driven = 0;
  for (size_t i = 0; i < size; ++i) {
    CHECK(c->red[i] == 0xFF);
    if (previous[i] == c->black[i]) {
      CHECK(panel[i] == c->black[i]); /* Undriven pixels already show the target. */
      continue;
    }
    /* A driven byte is driven completely, and only inside a digit cell. */
    CHECK(in_cells(i) && previous[i] == (uint8_t)~c->black[i]);
    ++driven;
  }
  CHECK(driven > 0);
  if (fail_next) return ESP_FAIL;
  memcpy(panel, c->black, size);
  m->total_ms = shake_long ? 9800 : 6700;
  return ESP_OK;
}
static unsigned bands;
esp_err_t epd_clock_band_refresh(const epd_canvas_t *c, unsigned y, unsigned height, uint32_t *ms) {
  ++bands;
  CHECK(y == 50 && height == 162);
  for (size_t i = 0; i < sizeof(panel); ++i)
    if (i / 50u < y || i / 50u >= y + height) CHECK(panel[i] == c->black[i]);
  if (fail_next) return ESP_FAIL;
  memcpy(panel, c->black, sizeof(panel));
  *ms = 17700;
  return ESP_OK;
}

static int64_t at(const char *text) {
  int64_t ms;
  CHECK(clock_probe_parse(text, &ms));
  return ms;
}

int main(int argc, char **argv) {
  CHECK(display_text_init());
  CHECK(display_text_supports("局部刷新 短长抖动官方星期一二三四五六日"));
  int64_t ms;
  CHECK(at("2026-12-21T23:12:05.123") == 1797894725123LL);
  CHECK(at("2028-02-29T00:00:00.000") == 1835395200000LL);
  CHECK(!clock_probe_parse("2026-02-30T00:00:00.000", &ms) && !clock_probe_parse("2026-12-21T24:00:00.000", &ms));
  CHECK(!clock_probe_parse("2026-12-21T23:12:05", &ms) && !clock_probe_parse("", &ms) && !clock_probe_parse(NULL, &ms));

  /* Same timing in all tables, balanced pushes, target color last. */
  for (unsigned profile = 0; profile < SHAKE_COUNT; ++profile) {
    uint8_t vcom[44], lut[44];
    CHECK(shake_make_lut(0, (shake_profile_t)profile, vcom) == 44);
    unsigned frames = 0;
    for (unsigned table = 0; table < 5; ++table) {
      CHECK(shake_make_lut(table, (shake_profile_t)profile, lut) == (table ? 42u : 44u));
      int net = 0, last = 0;
      frames = 0;
      for (unsigned row = 0; row < 42; row += 6) {
        CHECK(!memcmp(lut + row + 1, vcom + row + 1, 5));
        for (unsigned phase = 0; phase < 4; ++phase) {
          const unsigned level = lut[row] >> (6 - 2 * phase) & 3u, time = lut[row + 1 + phase] * lut[row + 5];
          CHECK(level != 3);
          frames += time;
          if (level && time) last = level == 1 ? 1 : -1;
          net += (level == 1 ? 1 : level == 2 ? -1 : 0) * (int)time;
        }
      }
      CHECK(net == 0 && last == (table == 2 ? -1 : table == 3 ? 1 : 0));
    }
    CHECK(frames == (profile == SHAKE_SHORT ? 645u : 949u)); /* 6.45 s and 9.49 s */
  }
  uint8_t none[44];
  CHECK(!shake_make_lut(5, SHAKE_SHORT, none) && !shake_make_lut(0, SHAKE_COUNT, none) && !shake_make_lut(0, SHAKE_SHORT, NULL));

  static clock_probe_t clock;
  epd_canvas_t c = {.black = black, .red = red};
  clock_probe_action_t action;
  epd_quiet_metrics_t m;
  unsigned y, h;
  const int64_t start = at("2026-12-21T22:58:30.000");
#define STEP(time, force) clock_probe_step(&clock, &c, (time), (force), &action, &y, &h, &m)
  CHECK(STEP(start, false) == ESP_OK && action == CLOCK_PROBE_FULL && fulls == 1);
  if (argc > 1) {
    FILE *f = fopen(argv[1], "wb");
    CHECK(f);
    fprintf(f, "P4\n400 300\n");
    for (size_t i = 0; i < sizeof(black); ++i) fputc((uint8_t)~black[i], f);
    CHECK(!fclose(f));
  }
  /* The cells hold digits only: blank them and the rest must match a frame
   * whose four digits are all different. */
  static uint8_t other[EPD_CANVAS_BUFFER_SIZE];
  clock_probe_render(&c, at("2026-12-21T09:16:00.000") / 60000, CLOCK_MODE_SHAKE_SHORT);
  memcpy(other, black, sizeof(other));
  clock_probe_render(&c, start / 60000, CLOCK_MODE_SHAKE_SHORT);
  for (size_t i = 0; i < sizeof(black); ++i) {
    if (!in_cells(i)) CHECK(other[i] == black[i]);
    const unsigned row = (unsigned)(i / 50u), col = (unsigned)(i % 50u);
    if (in_cells(i) && (row < 56 || row >= 206)) CHECK(black[i] == 0xFF);
    if (row >= 50 && row < 212 && (col == 0 || col == 49)) CHECK(black[i] == 0xFF);
  }

  CHECK(STEP(start + 29999, false) == ESP_OK && action == CLOCK_PROBE_IDLE);
  /* 22:58 -> 22:59 changes one digit: exactly its 11 x 162 byte cell moves. */
  CHECK(STEP(start + 30000, false) == ESP_OK && action == CLOCK_PROBE_PARTIAL && clock.partials == 1);
  CHECK(partials == 1 && !shake_long && driven == 11 * 162 && !memcmp(panel, black, sizeof(panel)));
  /* A resync just before the boundary must not bring the old minute back. */
  CHECK(STEP(start + 29500, false) == ESP_OK && action == CLOCK_PROBE_IDLE);
  /* A new hour is a full refresh, restarts the count and keeps the mode. */
  CHECK(STEP(start + 90000, false) == ESP_OK && action == CLOCK_PROBE_FULL && clock.partials == 0);
  CHECK(clock.mode == CLOCK_MODE_SHAKE_SHORT);
  for (unsigned i = 1; i < 60; ++i) {
    CHECK(STEP(start + 90000 + i * 60000, false) == ESP_OK && action == CLOCK_PROBE_PARTIAL);
    CHECK(driven == (i % 10u ? 11u : 23u) * 162u);
  }
  CHECK(clock.partials == 59 && fulls == 2 && partials == 60);

  /* A press selects the next mode with a full refresh. */
  const int64_t day = at("2026-12-22T10:00:00.100");
  CHECK(STEP(day, true) == ESP_OK && action == CLOCK_PROBE_FULL && clock.mode == CLOCK_MODE_SHAKE_LONG);
  for (unsigned i = 1; i < 60; ++i)
    CHECK(STEP(day + i * 60000, false) == ESP_OK && action == CLOCK_PROBE_PARTIAL && m.total_ms == 9800 && shake_long);
  CHECK(!memcmp(panel, black, sizeof(panel)));
  const unsigned fast = partials;
  CHECK(STEP(day + 3 * 3600000, true) == ESP_OK && clock.mode == CLOCK_MODE_OFFICIAL);
  for (unsigned i = 1; i < 60; ++i)
    CHECK(STEP(day + 3 * 3600000 + i * 60000, false) == ESP_OK && action == CLOCK_PROBE_PARTIAL && m.total_ms == 17700);
  CHECK(partials == fast && bands == 59 && !memcmp(panel, black, sizeof(panel)));
  /* Midnight changes the date: the hour rule already makes it a full refresh. */
  CHECK(STEP(at("2026-12-23T00:00:00.100"), false) == ESP_OK && action == CLOCK_PROBE_FULL);
  /* The fast waveform needs a full baseline after the official band. */
  CHECK(STEP(at("2026-12-23T00:00:10.000"), true) == ESP_OK && action == CLOCK_PROBE_FULL && clock.mode == CLOCK_MODE_SHAKE_SHORT);

  fail_next = true;
  CHECK(STEP(at("2026-12-23T00:01:00.000"), false) == ESP_FAIL && clock.faulted && clock.minute == at("2026-12-23T00:00:00.000") / 60000);
  fail_next = false;
  CHECK(STEP(at("2026-12-23T00:02:00.000"), true) == ESP_ERR_INVALID_STATE && fulls == 6);
  puts("PASS: clock probe: time parsing, two balanced shaking waveforms and the official band, hourly and forced full refresh, resync guard, fault latch");
  return 0;
}
