/* Host regression for the reset-resume policy in main/power_resume.h. */
#include "power_resume.h"
#include "../test_check.h"

int main(void) {
  /* A fresh power-on or a reset outside a session needs the 3-second press. */
  CHECK(power_resume_decide(false, false, false, 0) == POWER_RESUME_NONE);
  CHECK(power_resume_decide(true, false, false, 0) == POWER_RESUME_NONE);
  CHECK(power_resume_decide(false, true, false, 0) == POWER_RESUME_NONE);

  /* USB resets keep the existing behaviour. */
  CHECK(power_resume_decide(true, false, true, 0) == POWER_RESUME_USB);
  CHECK(power_resume_decide(true, false, true, POWER_BROWNOUT_RESUME_LIMIT) ==
        POWER_RESUME_USB);

  /* Brownouts resume a running session, but only a bounded number of times. */
  for (uint32_t n = 0; n < POWER_BROWNOUT_RESUME_LIMIT; ++n) {
    CHECK(power_resume_decide(false, true, true, n) == POWER_RESUME_BROWNOUT);
  }
  CHECK(power_resume_decide(false, true, true, POWER_BROWNOUT_RESUME_LIMIT) ==
        POWER_RESUME_NONE);

  /* Panics, watchdogs and other resets never skip the press. */
  CHECK(power_resume_decide(false, false, true, 0) == POWER_RESUME_NONE);
  return 0;
}
