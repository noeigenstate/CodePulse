#pragma once
/* Black/white waveform with a shaking stage, for the clock probe only.
 * Long pushes alone leave the old digit visible. The published tri-color table
 * for this panel family (see epd-waveform-probe/waveform_data.h) spends most of
 * its time on short alternating pulses that loosen the particles, and drives
 * the color afterwards; this table copies that idea, not its numbers.
 * Every group pushes as long one way as the other, so each table is balanced.
 * Pixels whose OLD equals NEW stay at ground. 100 Hz: one frame is 10 ms. */
#include <stddef.h>
#include <stdint.h>
#include <string.h>

typedef enum { SHAKE_SHORT, SHAKE_LONG, SHAKE_COUNT } shake_profile_t;

/* Tables: 0 VCOM, 1 white->white, 2 black->white, 3 white->black, 4 black->black. */
static size_t shake_make_lut(unsigned table, shake_profile_t profile, uint8_t out[44]) {
  /* {frames per polarity, repeats}: erase, slow shake, fast shake, write. */
  static const uint8_t groups[SHAKE_COUNT][4][2] = {
      {{50, 1}, {14, 8}, {10, 4}, {120, 1}},
      {{50, 1}, {14, 16}, {10, 8}, {120, 1}},
  };
  if (table >= 5 || (unsigned)profile >= SHAKE_COUNT || !out) return 0;
  memset(out, 0, 44);
  /* 01 pushes to black, 10 to white: opposite color first, target last. */
  const uint8_t level = table == 2 ? 0x60 : table == 3 ? 0x90 : 0x00;
  for (unsigned g = 0; g < 4; ++g) {
    out[g * 6] = level;
    out[g * 6 + 1] = out[g * 6 + 2] = groups[profile][g][0];
    out[g * 6 + 5] = groups[profile][g][1];
  }
  out[4 * 6 + 1] = out[4 * 6 + 5] = 1; /* end on one ground frame */
  return table == 0 ? 44 : 42;
}
