#pragma once

#include <stdbool.h>

typedef enum {
  PANEL_STARTUP,
  PANEL_STATUS_CHANGE,
  PANEL_CONFIG_APPLIED,
  PANEL_SHORT_PRESS,
  /* The desktop asked for a specific screen (temporary display or a pin). */
  PANEL_EXPLICIT_DISPLAY,
} panel_request_t;

/* A provisioning event normally forces fresh content just like a button
 * press. Only a button press or an explicit desktop display request may start
 * a deferred first refresh; status changes and provisioning never do.
 * Use the current boot's successful optical baseline, never an NVS flag. */
static inline bool panel_request_allowed(bool initialized, bool faulted,
                                         panel_request_t request) {
  if (faulted) return false;
#if defined(CODEPULSE_CONNECT_FIRST) && CODEPULSE_CONNECT_FIRST
  return initialized || request == PANEL_SHORT_PRESS ||
         request == PANEL_EXPLICIT_DISPLAY;
#else
  (void)initialized;
  (void)request;
  return true;
#endif
}
