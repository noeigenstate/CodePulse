#pragma once

#include <stdbool.h>
#include <stdint.h>

/* Without a battery the BQ24075 USB500 input limit cannot cover the Wi-Fi RF
 * start-up peak; the brownout detector then resets the chip. PWR_HOLD is held
 * through that reset, so a running power session resumes instead of waiting
 * for a new 3-second press. The PHY starts at its lowest TX power after a
 * brownout reset (CONFIG_ESP_PHY_REDUCE_TX_POWER). */
#define POWER_BROWNOUT_RESUME_LIMIT UINT32_C(3)

typedef enum {
  POWER_RESUME_NONE,
  POWER_RESUME_USB,
  POWER_RESUME_BROWNOUT,
} power_resume_t;

/* Decides whether a reset continues the active power session. Consecutive
 * brownout resumes are bounded so a supply that cannot run the board ends in
 * the normal shutdown path instead of an endless reset loop. */
static inline power_resume_t power_resume_decide(bool usb_reset,
                                                 bool brownout_reset,
                                                 bool session_active,
                                                 uint32_t brownout_resumes) {
  if (!session_active) return POWER_RESUME_NONE;
  if (usb_reset) return POWER_RESUME_USB;
  if (brownout_reset && brownout_resumes < POWER_BROWNOUT_RESUME_LIMIT) {
    return POWER_RESUME_BROWNOUT;
  }
  return POWER_RESUME_NONE;
}
