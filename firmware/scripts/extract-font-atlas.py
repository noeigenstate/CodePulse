"""Generate Flash-XIP uncompressed font atlas and wrapper without modifying display_text.c."""
from pathlib import Path
import re
import sys
import zlib


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("usage: extract-font-atlas.py <firmware_main_dir> <out_dir>")
    main_dir = Path(sys.argv[1]).resolve()
    out_dir = Path(sys.argv[2]).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    header = (main_dir / "display_font_data.h").read_text(encoding="utf-8")
    source = (main_dir / "display_text.c").read_text(encoding="utf-8")

    size_m = re.search(r"#define\s+DISPLAY_FONT_ATLAS_SIZE\s+(\d+)u?", header)
    rec_m = re.search(r"#define\s+DISPLAY_GLYPH_RECORD_SIZE\s+(\d+)u?", header)
    tables_m = re.search(r"font_tables\[\]\s*=\s*\{(.*?)\};", header, re.S)
    comp_m = re.search(r"static const uint8_t font_compressed\[\]\s*=\s*\{(.*?)\};", header, re.S)
    if not (size_m and rec_m and tables_m and comp_m):
        raise RuntimeError("Failed to parse display_font_data.h")

    atlas_size = int(size_m.group(1))
    rec_size = int(rec_m.group(1))
    tables = [(int(a), int(b)) for a, b in re.findall(r"\{(\d+)u?,(\d+)u?\}", tables_m.group(1))]
    comp_bytes = bytes(int(x, 16) for x in re.findall(r"0x[0-9a-fA-F]+", comp_m.group(1)))

    atlas = bytearray(zlib.decompress(comp_bytes))
    if len(atlas) != atlas_size:
        raise RuntimeError(f"Atlas size mismatch: {len(atlas)} != {atlas_size}")

    for table_offset, count in tables:
        offset = 0
        for i in range(count):
            p = table_offset + i * rec_size
            offset = (offset + atlas[p] + (atlas[p + 1] << 8) + (atlas[p + 2] << 16)) & 0xFFFFFF
            atlas[p] = offset & 0xFF
            atlas[p + 1] = (offset >> 8) & 0xFF
            atlas[p + 2] = (offset >> 16) & 0xFF

    (out_dir / "font_atlas.bin").write_bytes(atlas)

    xip_header = header[:comp_m.start()] + "/* font_compressed omitted in Flash-XIP mode */\n"
    (out_dir / "display_font_data_xip.h").write_text(xip_header, encoding="utf-8")

    # Replace display_text_init body and header include without touching original display_text.c.
    xip_src = source.replace('#include "display_font_data.h"', '#include "display_font_data_xip.h"', 1)
    init_pat = re.compile(r"static uint8_t \*atlas;\s*bool display_text_init\(void\)\s*\{.*?\n\}", re.S)
    replacement = (
        "extern const uint8_t _binary_font_atlas_bin_start[];\n"
        "extern const uint8_t _binary_font_atlas_bin_end[];\n"
        "static const uint8_t *atlas;\n"
        "bool display_text_init(void) {\n"
        "  if (atlas) return true;\n"
        "  if ((size_t)(_binary_font_atlas_bin_end - _binary_font_atlas_bin_start) != DISPLAY_FONT_ATLAS_SIZE)\n"
        "    return false;\n"
        "  atlas = _binary_font_atlas_bin_start;\n"
        "  return true;\n"
        "}"
    )
    xip_src, count = init_pat.subn(replacement, xip_src, count=1)
    if count != 1:
        raise RuntimeError("Failed to patch display_text_init for Flash-XIP mode")
    (out_dir / "display_text_xip.c").write_text(xip_src, encoding="utf-8")
    print(f"Generated Flash-XIP font_atlas.bin ({len(atlas)} bytes; stripped {len(comp_bytes)} compressed bytes)")


if __name__ == "__main__":
    main()
