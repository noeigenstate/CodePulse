#include "aht20.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "board_pins.h"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "esp_check.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define AHT20_ADDRESS 0x38
#define AHT20_I2C_TIMEOUT_MS 100
#define AHT20_MEASUREMENT_TIMEOUT_MS 200

static const char *TAG = "aht20";
static i2c_master_bus_handle_t s_bus;
static i2c_master_dev_handle_t s_device;
/* Bus diagnostics run once per boot so a missing sensor does not flood the log. */
static bool s_levels_logged;
static bool s_bus_scanned;
static bool s_protocol_probed;

static void aht20_log_line_levels(void) {
  gpio_config_t input = {
      .pin_bit_mask = (1ULL << PIN_I2C_SDA) | (1ULL << PIN_I2C_SCL),
      .mode = GPIO_MODE_INPUT,
      .pull_up_en = GPIO_PULLUP_DISABLE,
      .pull_down_en = GPIO_PULLDOWN_DISABLE,
      .intr_type = GPIO_INTR_DISABLE,
  };
  if (gpio_config(&input) != ESP_OK) {
    return;
  }
  esp_rom_delay_us(100);
  const int sda_open = gpio_get_level(PIN_I2C_SDA);
  const int scl_open = gpio_get_level(PIN_I2C_SCL);

  /* The internal ~45k pull-down cannot beat a fitted 4.7k pull-up. */
  input.pull_down_en = GPIO_PULLDOWN_ENABLE;
  if (gpio_config(&input) != ESP_OK) {
    return;
  }
  esp_rom_delay_us(100);
  const int sda_down = gpio_get_level(PIN_I2C_SDA);
  const int scl_down = gpio_get_level(PIN_I2C_SCL);
  input.pull_down_en = GPIO_PULLDOWN_DISABLE;
  (void)gpio_config(&input);

  ESP_LOGI(TAG,
           "bus lines: SDA(GPIO%d) open=%d pulldown=%d, SCL(GPIO%d) open=%d "
           "pulldown=%d (healthy: all 1)",
           PIN_I2C_SDA, sda_open, sda_down, PIN_I2C_SCL, scl_open, scl_down);
}

static void aht20_scan_bus(void) {
  unsigned found = 0;
  for (uint16_t address = 0x08; address <= 0x77; ++address) {
    const esp_err_t err = i2c_master_probe(s_bus, address, 20);
    if (err == ESP_OK) {
      ESP_LOGW(TAG, "bus scan: device acknowledged at 0x%02x", address);
      ++found;
    } else if (err != ESP_ERR_NOT_FOUND) {
      ESP_LOGW(TAG, "bus scan stopped at 0x%02x: %s (bus stuck or no pull-up)",
               address, esp_err_to_name(err));
      return;
    }
  }
  ESP_LOGW(TAG, "bus scan finished: %u device(s) acknowledged", found);
}

static void aht20_log_step(const char *step, esp_err_t err, const uint8_t *data,
                           size_t length) {
  char hex[3 * 7 + 1] = {0};
  for (size_t i = 0; err == ESP_OK && i < length && i < 7; ++i) {
    static const char digits[] = "0123456789abcdef";
    hex[3 * i] = digits[data[i] >> 4];
    hex[3 * i + 1] = digits[data[i] & 0x0F];
    hex[3 * i + 2] = ' ';
  }
  ESP_LOGW(TAG, "protocol probe: %s -> %s %s", step, esp_err_to_name(err), hex);
}

/* One-off evidence for a sensor that ACKs its address but fails reads: each
 * datasheet transaction is tried on its own and its raw result is logged. */
static void aht20_probe_protocol(void) {
  uint8_t data[7] = {0};
  esp_err_t err = i2c_master_receive(s_device, data, 1, AHT20_I2C_TIMEOUT_MS);
  aht20_log_step("read status", err, data, 1);

  const uint8_t status_command = 0x71;
  err = i2c_master_transmit(s_device, &status_command, 1, AHT20_I2C_TIMEOUT_MS);
  aht20_log_step("write 0x71", err, NULL, 0);

  const uint8_t reset = 0xBA;
  err = i2c_master_transmit(s_device, &reset, 1, AHT20_I2C_TIMEOUT_MS);
  aht20_log_step("soft reset 0xBA", err, NULL, 0);
  vTaskDelay(pdMS_TO_TICKS(40));
  err = i2c_master_receive(s_device, data, 1, AHT20_I2C_TIMEOUT_MS);
  aht20_log_step("read status after reset", err, data, 1);

  const uint8_t trigger[] = {0xAC, 0x33, 0x00};
  err = i2c_master_transmit(s_device, trigger, sizeof(trigger), AHT20_I2C_TIMEOUT_MS);
  aht20_log_step("trigger 0xAC 33 00", err, NULL, 0);
  vTaskDelay(pdMS_TO_TICKS(100));
  err = i2c_master_receive(s_device, data, sizeof(data), AHT20_I2C_TIMEOUT_MS);
  aht20_log_step("read measurement", err, data, sizeof(data));

  i2c_master_dev_handle_t slow = NULL;
  const i2c_device_config_t slow_config = {
      .dev_addr_length = I2C_ADDR_BIT_LEN_7,
      .device_address = AHT20_ADDRESS,
      .scl_speed_hz = 20000,
  };
  if (i2c_master_bus_add_device(s_bus, &slow_config, &slow) == ESP_OK) {
    err = i2c_master_receive(slow, data, 1, AHT20_I2C_TIMEOUT_MS);
    aht20_log_step("read status at 20 kHz", err, data, 1);
    err = i2c_master_transmit(slow, trigger, sizeof(trigger), AHT20_I2C_TIMEOUT_MS);
    aht20_log_step("trigger at 20 kHz", err, NULL, 0);
    vTaskDelay(pdMS_TO_TICKS(100));
    err = i2c_master_receive(slow, data, sizeof(data), AHT20_I2C_TIMEOUT_MS);
    aht20_log_step("read measurement at 20 kHz", err, data, sizeof(data));
    i2c_master_bus_rm_device(slow);
  }
}

/* Bit-banged I2C (open drain: drive low or release to the 4.7k pull-ups) that
 * bypasses the I2C peripheral and logs every ACK bit, once per boot. */
#define AHT20_BB_HALF_US 20
static bool s_bitbang_probed;
static bool s_bb_stretched;

static void bb_release(gpio_num_t pin) { gpio_set_direction(pin, GPIO_MODE_INPUT); }
static void bb_low(gpio_num_t pin) {
  gpio_set_level(pin, 0);
  gpio_set_direction(pin, GPIO_MODE_OUTPUT);
}
static void bb_scl_high(void) {
  bb_release(PIN_I2C_SCL);
  for (int i = 0; i < 2000 && gpio_get_level(PIN_I2C_SCL) == 0; ++i) esp_rom_delay_us(1);
  if (gpio_get_level(PIN_I2C_SCL) == 0) s_bb_stretched = true;
  esp_rom_delay_us(AHT20_BB_HALF_US);
}
static void bb_start(void) {
  bb_release(PIN_I2C_SDA);
  bb_scl_high();
  bb_low(PIN_I2C_SDA);
  esp_rom_delay_us(AHT20_BB_HALF_US);
  bb_low(PIN_I2C_SCL);
  esp_rom_delay_us(AHT20_BB_HALF_US);
}
static void bb_stop(void) {
  bb_low(PIN_I2C_SDA);
  esp_rom_delay_us(AHT20_BB_HALF_US);
  bb_scl_high();
  bb_release(PIN_I2C_SDA);
  esp_rom_delay_us(AHT20_BB_HALF_US);
}
static bool bb_write(uint8_t byte) {
  for (int bit = 7; bit >= 0; --bit) {
    if ((byte >> bit) & 1) bb_release(PIN_I2C_SDA);
    else bb_low(PIN_I2C_SDA);
    esp_rom_delay_us(AHT20_BB_HALF_US);
    bb_scl_high();
    bb_low(PIN_I2C_SCL);
  }
  bb_release(PIN_I2C_SDA);
  esp_rom_delay_us(AHT20_BB_HALF_US);
  bb_scl_high();
  const bool ack = gpio_get_level(PIN_I2C_SDA) == 0;
  bb_low(PIN_I2C_SCL);
  esp_rom_delay_us(AHT20_BB_HALF_US);
  return ack;
}
static uint8_t bb_read(bool ack) {
  uint8_t byte = 0;
  bb_release(PIN_I2C_SDA);
  for (int bit = 0; bit < 8; ++bit) {
    esp_rom_delay_us(AHT20_BB_HALF_US);
    bb_scl_high();
    byte = (uint8_t)((byte << 1) | (gpio_get_level(PIN_I2C_SDA) ? 1 : 0));
    bb_low(PIN_I2C_SCL);
  }
  if (ack) bb_low(PIN_I2C_SDA);
  esp_rom_delay_us(AHT20_BB_HALF_US);
  bb_scl_high();
  bb_low(PIN_I2C_SCL);
  bb_release(PIN_I2C_SDA);
  esp_rom_delay_us(AHT20_BB_HALF_US);
  return byte;
}

static void aht20_bitbang_probe(void) {
  const gpio_config_t pins = {
      .pin_bit_mask = (1ULL << PIN_I2C_SDA) | (1ULL << PIN_I2C_SCL),
      .mode = GPIO_MODE_INPUT,
      .pull_up_en = GPIO_PULLUP_DISABLE,
      .pull_down_en = GPIO_PULLDOWN_DISABLE,
      .intr_type = GPIO_INTR_DISABLE,
  };
  if (gpio_config(&pins) != ESP_OK) return;
  s_bb_stretched = false;
  /* Nine clocks free a slave that still holds SDA from an earlier transfer. */
  for (int i = 0; i < 9 && gpio_get_level(PIN_I2C_SDA) == 0; ++i) {
    bb_low(PIN_I2C_SCL);
    esp_rom_delay_us(AHT20_BB_HALF_US);
    bb_scl_high();
  }
  bb_stop();

  bb_start();
  const bool addr_w = bb_write(0x70);
  bb_stop();
  ESP_LOGW(TAG, "bitbang: addr 0x70 (write) ack=%d", addr_w);

  bb_start();
  const bool reset_addr = bb_write(0x70);
  const bool reset_cmd = reset_addr && bb_write(0xBA);
  bb_stop();
  ESP_LOGW(TAG, "bitbang: soft reset addr ack=%d cmd 0xBA ack=%d", reset_addr, reset_cmd);
  vTaskDelay(pdMS_TO_TICKS(40));

  bb_start();
  const bool addr_r = bb_write(0x71);
  const uint8_t status = addr_r ? bb_read(false) : 0;
  bb_stop();
  ESP_LOGW(TAG, "bitbang: addr 0x71 (read) ack=%d status=0x%02x", addr_r, status);

  bb_start();
  bool trig = bb_write(0x70);
  const bool t1 = trig && bb_write(0xAC);
  const bool t2 = t1 && bb_write(0x33);
  const bool t3 = t2 && bb_write(0x00);
  bb_stop();
  ESP_LOGW(TAG, "bitbang: trigger acks addr=%d AC=%d 33=%d 00=%d", trig, t1, t2, t3);
  vTaskDelay(pdMS_TO_TICKS(100));

  uint8_t data[7] = {0};
  bb_start();
  const bool meas_addr = bb_write(0x71);
  for (int i = 0; meas_addr && i < 7; ++i) data[i] = bb_read(i < 6);
  bb_stop();
  ESP_LOGW(TAG, "bitbang: measurement ack=%d data=%02x %02x %02x %02x %02x %02x %02x "
                "stretch_timeout=%d sda=%d scl=%d",
           meas_addr, data[0], data[1], data[2], data[3], data[4], data[5], data[6],
           s_bb_stretched, gpio_get_level(PIN_I2C_SDA), gpio_get_level(PIN_I2C_SCL));
}

static void aht20_cleanup(void) {
  if (s_device != NULL) {
    i2c_master_bus_rm_device(s_device);
    s_device = NULL;
  }
  if (s_bus != NULL) {
    i2c_del_master_bus(s_bus);
    s_bus = NULL;
  }
}

static uint8_t aht20_crc8(const uint8_t *data, size_t length) {
  uint8_t crc = 0xFF;

  for (size_t i = 0; i < length; ++i) {
    crc ^= data[i];
    for (uint8_t bit = 0; bit < 8; ++bit) {
      crc = (crc & 0x80U) != 0 ? (uint8_t)((crc << 1) ^ 0x31U)
                               : (uint8_t)(crc << 1);
    }
  }

  return crc;
}

static esp_err_t aht20_read_status(uint8_t *status) {
  /* The datasheet's "send 0x71" is the read address byte (0x38 << 1 | 1), not
   * a command: the status is the first byte of a plain read. Writing 0x71 as
   * data is NACKed by this sensor although its address ACKs. */
  return i2c_master_receive(s_device, status, 1, AHT20_I2C_TIMEOUT_MS);
}

esp_err_t aht20_init(void) {
  if (s_device != NULL) {
    return ESP_OK;
  }

  if (!s_levels_logged) {
    s_levels_logged = true;
    aht20_log_line_levels();
  }

  const i2c_master_bus_config_t bus_config = {
      .i2c_port = I2C_NUM_0,
      .sda_io_num = PIN_I2C_SDA,
      .scl_io_num = PIN_I2C_SCL,
      .clk_source = I2C_CLK_SRC_DEFAULT,
      .glitch_ignore_cnt = 7,
      .flags.enable_internal_pullup = false,
  };
  ESP_RETURN_ON_ERROR(i2c_new_master_bus(&bus_config, &s_bus), TAG,
                      "I2C bus initialization failed");

  const i2c_device_config_t device_config = {
      .dev_addr_length = I2C_ADDR_BIT_LEN_7,
      .device_address = AHT20_ADDRESS,
      .scl_speed_hz = 100000,
  };

  esp_err_t err = i2c_master_bus_add_device(s_bus, &device_config, &s_device);
  if (err != ESP_OK) {
    i2c_del_master_bus(s_bus);
    s_bus = NULL;
    return err;
  }

  vTaskDelay(pdMS_TO_TICKS(100));

  uint8_t status = 0;
  err = aht20_read_status(&status);
  if (err != ESP_OK) {
    /* Datasheet recovery: a soft reset returns the sensor to its power-on
     * state without cycling VDD; wait 20 ms (40 here) before talking again. */
    const uint8_t reset = 0xBA;
    if (i2c_master_transmit(s_device, &reset, 1, AHT20_I2C_TIMEOUT_MS) == ESP_OK) {
      vTaskDelay(pdMS_TO_TICKS(40));
      err = aht20_read_status(&status);
    }
  }
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "sensor did not respond at I2C address 0x%02x",
             AHT20_ADDRESS);
    if (!s_protocol_probed) {
      s_protocol_probed = true;
      aht20_probe_protocol();
    }
    if (!s_bus_scanned) {
      s_bus_scanned = true;
      aht20_scan_bus();
    }
    aht20_cleanup();
    if (!s_bitbang_probed) {
      s_bitbang_probed = true;
      aht20_bitbang_probe();
    }
    return err;
  }

  if ((status & 0x08U) == 0) {
    const uint8_t initialize[] = {0xBE, 0x08, 0x00};
    err = i2c_master_transmit(s_device, initialize, sizeof(initialize),
                              AHT20_I2C_TIMEOUT_MS);
    if (err != ESP_OK) {
      ESP_LOGE(TAG, "calibration initialization failed: %s",
               esp_err_to_name(err));
      aht20_cleanup();
      return err;
    }
    vTaskDelay(pdMS_TO_TICKS(10));

    err = aht20_read_status(&status);
    if (err != ESP_OK) {
      ESP_LOGE(TAG, "status read failed after calibration: %s",
               esp_err_to_name(err));
      aht20_cleanup();
      return err;
    }
    if ((status & 0x08U) == 0) {
      ESP_LOGE(TAG, "sensor calibration bit is not set (status=0x%02x)",
               status);
      aht20_cleanup();
      return ESP_ERR_INVALID_RESPONSE;
    }
  }

  ESP_LOGI(TAG, "AHT20 ready at 0x%02x (status=0x%02x)", AHT20_ADDRESS, status);
  return ESP_OK;
}

esp_err_t aht20_read(aht20_sample_t *sample) {
  if (sample == NULL) {
    return ESP_ERR_INVALID_ARG;
  }
  if (s_device == NULL) {
    return ESP_ERR_INVALID_STATE;
  }

  const uint8_t trigger[] = {0xAC, 0x33, 0x00};
  ESP_RETURN_ON_ERROR(i2c_master_transmit(s_device, trigger, sizeof(trigger),
                                          AHT20_I2C_TIMEOUT_MS),
                      TAG, "measurement trigger failed");

  vTaskDelay(pdMS_TO_TICKS(80));

  uint8_t data[7] = {0};
  const TickType_t deadline =
      xTaskGetTickCount() + pdMS_TO_TICKS(AHT20_MEASUREMENT_TIMEOUT_MS);
  do {
    ESP_RETURN_ON_ERROR(
        i2c_master_receive(s_device, data, sizeof(data), AHT20_I2C_TIMEOUT_MS),
        TAG, "measurement read failed");
    if ((data[0] & 0x80U) == 0) {
      break;
    }
    vTaskDelay(pdMS_TO_TICKS(10));
  } while ((int32_t)(deadline - xTaskGetTickCount()) > 0);

  if ((data[0] & 0x80U) != 0) {
    return ESP_ERR_TIMEOUT;
  }
  if ((data[0] & 0x08U) == 0) {
    return ESP_ERR_INVALID_STATE;
  }
  if (aht20_crc8(data, 6) != data[6]) {
    ESP_LOGE(TAG, "CRC mismatch: calculated=0x%02x received=0x%02x",
             aht20_crc8(data, 6), data[6]);
    return ESP_ERR_INVALID_CRC;
  }

  const uint32_t humidity_raw = ((uint32_t)data[1] << 12) |
                                ((uint32_t)data[2] << 4) |
                                ((uint32_t)data[3] >> 4);
  const uint32_t temperature_raw =
      (((uint32_t)data[3] & 0x0FU) << 16) | ((uint32_t)data[4] << 8) | data[5];

  sample->humidity_rh = (float)humidity_raw * 100.0F / 1048576.0F;
  sample->temperature_c = (float)temperature_raw * 200.0F / 1048576.0F - 50.0F;

  if (sample->temperature_c < -40.0F || sample->temperature_c > 85.0F ||
      sample->humidity_rh < 0.0F || sample->humidity_rh > 100.0F) {
    ESP_LOGE(TAG, "sample outside valid range: %.2f C, %.2f %%RH",
             sample->temperature_c, sample->humidity_rh);
    return ESP_ERR_INVALID_RESPONSE;
  }

  return ESP_OK;
}
