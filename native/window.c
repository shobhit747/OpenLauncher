/*
 * openlauncher-window — a tiny GTK3 host for OpenLauncher's terminal UI.
 *
 * The native helper owns a real application window and runs the existing
 * OpenLauncher TUI in a PTY. Output from the TUI is parsed into a cell grid
 * and painted with Cairo/Pango; keyboard, mouse, wheel and resize events are
 * translated back to the terminal sequences the TUI already understands.
 */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <glib-unix.h>
#include <gtk/gtk.h>
#include <locale.h>
#include <gdk/gdkkeysyms.h>
#include <pango/pangocairo.h>
#include <pty.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#define DEFAULT_COLS 110
#define DEFAULT_ROWS 30
#define MIN_COLS 40
#define MIN_ROWS 12
#define PAD_X 16
#define PAD_Y 14
#define CONT_CP 0xFFFFFFFFu
#define DEFAULT_ACCENT_RGB 0xffafd7u
#define ART_SLOTS 2
#define ART_MAX_COLUMNS 1024
#define ART_MAX_ROWS 1024
#define ART_MAX_CELLS 200000
#define OSC_MAX_BYTES (2u * 1024u * 1024u)
#define ART_FONT_SIZE_PX 6

/* ------------------------------------------------------------------------- */
/* Cell grid                                                                 */
/* ------------------------------------------------------------------------- */

typedef struct {
  uint8_t mode; /* 0 = default, 1 = xterm-256 index, 2 = 24-bit RGB */
  uint8_t r;
  uint8_t g;
  uint8_t b;
  uint16_t index;
} TermColor;

static TermColor color_default(void) {
  TermColor c = {0, 0, 0, 0, 0};
  return c;
}

static TermColor color_index(uint16_t index) {
  TermColor c = {1, 0, 0, 0, index};
  return c;
}

static TermColor color_rgb(uint8_t r, uint8_t g, uint8_t b) {
  TermColor c = {2, r, g, b, 0};
  return c;
}

static gboolean color_equal(TermColor a, TermColor b) {
  if (a.mode != b.mode) return FALSE;
  if (a.mode == 2) return a.r == b.r && a.g == b.g && a.b == b.b;
  if (a.mode == 1) return a.index == b.index;
  return TRUE;
}

static int parse_hex_rgb(const char *hex, uint32_t *rgb) {
  if (hex == NULL || hex[0] != '#' || strlen(hex) != 7) return 0;
  uint32_t value = 0;
  for (int i = 1; i < 7; i++) {
    char ch = hex[i];
    uint32_t digit;
    if (ch >= '0' && ch <= '9') digit = (uint32_t)(ch - '0');
    else if (ch >= 'a' && ch <= 'f') digit = (uint32_t)(ch - 'a' + 10);
    else if (ch >= 'A' && ch <= 'F') digit = (uint32_t)(ch - 'A' + 10);
    else return 0;
    value = (value << 4) | digit;
  }
  *rgb = value;
  return 1;
}

typedef struct {
  uint32_t cp; /* 0 = blank, CONT_CP = second half of a wide glyph */
  TermColor fg;
  TermColor bg;
  uint8_t bold;
  uint8_t width;
} Cell;

typedef struct {
  int cols;
  int rows;
  Cell *cells;
} Grid;

static void cell_blank(Cell *cell, TermColor bg) {
  cell->cp = 0;
  cell->fg = color_default();
  cell->bg = bg;
  cell->bold = 0;
  cell->width = 0;
}

static void grid_init(Grid *grid, int cols, int rows) {
  grid->cols = cols;
  grid->rows = rows;
  grid->cells = g_new0(Cell, (gsize)cols * (gsize)rows);
  for (int i = 0; i < cols * rows; i++) cell_blank(&grid->cells[i], color_default());
}

static void grid_free(Grid *grid) {
  g_free(grid->cells);
  grid->cells = NULL;
  grid->cols = 0;
  grid->rows = 0;
}

static Cell *grid_at(Grid *grid, int x, int y) {
  return &grid->cells[(gsize)y * (gsize)grid->cols + (gsize)x];
}

static void grid_clear(Grid *grid, TermColor bg) {
  for (int i = 0; i < grid->cols * grid->rows; i++) cell_blank(&grid->cells[i], bg);
}

static void grid_resize(Grid *grid, int cols, int rows) {
  if (grid->cols == cols && grid->rows == rows) return;
  Grid next;
  grid_init(&next, cols, rows);
  int copy_cols = cols < grid->cols ? cols : grid->cols;
  int copy_rows = rows < grid->rows ? rows : grid->rows;
  for (int y = 0; y < copy_rows; y++) {
    for (int x = 0; x < copy_cols; x++) {
      *grid_at(&next, x, y) = *grid_at(grid, x, y);
    }
  }
  grid_free(grid);
  *grid = next;
}

static void grid_copy(Grid *dst, const Grid *src) {
  if (dst->cols != src->cols || dst->rows != src->rows) {
    grid_resize(dst, src->cols, src->rows);
  }
  memcpy(dst->cells, src->cells, sizeof(Cell) * (size_t)src->cols * (size_t)src->rows);
}

static void grid_scroll_up(Grid *grid, int lines) {
  if (lines <= 0) return;
  if (lines > grid->rows) lines = grid->rows;
  if (grid->rows > lines) {
    memmove(grid->cells, grid->cells + (gsize)lines * (gsize)grid->cols,
            sizeof(Cell) * (size_t)(grid->rows - lines) * (size_t)grid->cols);
  }
  for (int y = grid->rows - lines; y < grid->rows; y++) {
    for (int x = 0; x < grid->cols; x++) cell_blank(grid_at(grid, x, y), color_default());
  }
}

/* A small wcwidth(): enough for CJK, emoji and combining marks. */
static int codepoint_width(uint32_t cp) {
  if (cp == 0) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return -1;
  if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x1ab0 && cp <= 0x1aff) ||
      (cp >= 0x1dc0 && cp <= 0x1dff) || (cp >= 0x20d0 && cp <= 0x20ff) ||
      (cp >= 0xfe20 && cp <= 0xfe2f) || (cp >= 0x200b && cp <= 0x200f) || cp == 0xfeff) {
    return 0;
  }
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf && cp != 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)) {
    return 2;
  }
  return 1;
}

/* ------------------------------------------------------------------------- */
/* Terminal emulator (the subset emitted by the OpenLauncher TUI)            */
/* ------------------------------------------------------------------------- */

typedef enum {
  STATE_GROUND = 0,
  STATE_ESC,
  STATE_CSI,
  STATE_OSC,
  STATE_OSC_ESC,
  STATE_CHARSET,
  STATE_STRING,
  STATE_STRING_ESC,
  STATE_UTF8
} ParserState;

/* High-resolution artwork overlay sent by the TUI over a private OSC sequence. */
typedef struct {
  int active;
  int col;
  int row;
  int width;
  int height;
  int columns;
  int rows;
  uint8_t *cells; /* columns * rows * 4 bytes: r, g, b, ascii */
  uint32_t revision;
} ArtOverlay;

typedef struct {
  Grid grid;    /* parser target */
  Grid display; /* last completed frame, painted by Cairo */
  int cols;
  int rows;
  int cursor_x;
  int cursor_y;
  int saved_x;
  int saved_y;
  TermColor fg;
  TermColor bg;
  int bold;
  int sync_active;
  int need_present;
  int mouse_1000;
  int mouse_1006;
  ParserState state;
  char csi[256];
  int csi_len;
  char *osc;
  size_t osc_len;
  size_t osc_cap;
  int osc_overflow;
  uint8_t accent_rgb[3];
  int accent_dirty;
  ArtOverlay art[ART_SLOTS];
  uint32_t art_revision_seq;
  uint32_t utf8_cp;
  int utf8_need;
} Terminal;

static void terminal_clear_line(Terminal *term, int y, int from, int to, TermColor bg) {
  if (y < 0 || y >= term->rows) return;
  if (from < 0) from = 0;
  if (to > term->cols) to = term->cols;
  for (int x = from; x < to; x++) cell_blank(grid_at(&term->grid, x, y), bg);
}

static void terminal_erase_display(Terminal *term, int mode) {
  if (mode == 2 || mode == 3) {
    grid_clear(&term->grid, term->bg);
    return;
  }
  if (mode == 0) {
    terminal_clear_line(term, term->cursor_y, term->cursor_x, term->cols, term->bg);
    for (int y = term->cursor_y + 1; y < term->rows; y++) {
      terminal_clear_line(term, y, 0, term->cols, term->bg);
    }
  } else if (mode == 1) {
    for (int y = 0; y < term->cursor_y; y++) terminal_clear_line(term, y, 0, term->cols, term->bg);
    terminal_clear_line(term, term->cursor_y, 0, term->cursor_x + 1, term->bg);
  }
}

static void terminal_linefeed(Terminal *term) {
  term->cursor_y++;
  if (term->cursor_y >= term->rows) {
    grid_scroll_up(&term->grid, 1);
    term->cursor_y = term->rows - 1;
  }
}

static void terminal_put_codepoint(Terminal *term, uint32_t cp) {
  int width = codepoint_width(cp);
  if (width <= 0) return;
  if (width > term->cols) width = 1;
  if (term->cursor_x + width > term->cols) {
    term->cursor_x = 0;
    terminal_linefeed(term);
  }
  if (term->cursor_x < 0) term->cursor_x = 0;
  if (term->cursor_y < 0) term->cursor_y = 0;
  if (term->cursor_y >= term->rows) term->cursor_y = term->rows - 1;

  int x = term->cursor_x;
  int y = term->cursor_y;
  Cell *old = grid_at(&term->grid, x, y);
  if (old->cp == CONT_CP && x > 0) {
    Cell *prev = grid_at(&term->grid, x - 1, y);
    if (prev->width == 2) cell_blank(prev, term->bg);
  } else if (old->width == 2 && x + 1 < term->cols) {
    cell_blank(grid_at(&term->grid, x + 1, y), term->bg);
  }
  if (width == 2 && x + 1 < term->cols) {
    Cell *next = grid_at(&term->grid, x + 1, y);
    if (next->cp == CONT_CP) {
      /* replacing a continuation cell; previous half is this cell already */
    }
  }

  Cell *cell = grid_at(&term->grid, x, y);
  cell->cp = cp;
  cell->fg = term->fg;
  cell->bg = term->bg;
  cell->bold = (uint8_t)(term->bold ? 1 : 0);
  cell->width = (uint8_t)width;
  if (width == 2) {
    Cell *cont = grid_at(&term->grid, x + 1, y);
    cont->cp = CONT_CP;
    cont->fg = term->fg;
    cont->bg = term->bg;
    cont->bold = (uint8_t)(term->bold ? 1 : 0);
    cont->width = 0;
  }
  term->cursor_x += width;
}

static void terminal_reset_attrs(Terminal *term) {
  term->fg = color_default();
  term->bg = color_default();
  term->bold = 0;
}

static void terminal_set_accent_hex(Terminal *term, const char *hex) {
  uint32_t rgb = 0;
  if (!parse_hex_rgb(hex, &rgb)) return;
  uint8_t r = (uint8_t)((rgb >> 16) & 0xff);
  uint8_t g = (uint8_t)((rgb >> 8) & 0xff);
  uint8_t b = (uint8_t)(rgb & 0xff);
  if (term->accent_rgb[0] == r && term->accent_rgb[1] == g && term->accent_rgb[2] == b) return;
  term->accent_rgb[0] = r;
  term->accent_rgb[1] = g;
  term->accent_rgb[2] = b;
  term->accent_dirty = 1;
}

static void art_overlay_clear_slot(Terminal *term, int slot) {
  ArtOverlay *ov = &term->art[slot];
  g_free(ov->cells);
  ov->cells = NULL;
  ov->active = 0;
  ov->columns = 0;
  ov->rows = 0;
  ov->revision = ++term->art_revision_seq;
}

static void art_overlay_clear_all(Terminal *term) {
  for (int i = 0; i < ART_SLOTS; i++) art_overlay_clear_slot(term, i);
}

static void terminal_osc_reset(Terminal *term) {
  term->osc_len = 0;
  term->osc_overflow = 0;
  if (term->osc != NULL) term->osc[0] = '\0';
}

static void terminal_osc_append(Terminal *term, uint8_t byte) {
  if (term->osc_overflow) return;
  if (term->osc_len + 1 >= OSC_MAX_BYTES) {
    term->osc_overflow = 1;
    return;
  }
  size_t need = term->osc_len + 2;
  if (need > term->osc_cap) {
    size_t cap = term->osc_cap > 0 ? term->osc_cap * 2 : 256;
    if (cap < need) cap = need;
    if (cap > OSC_MAX_BYTES) cap = OSC_MAX_BYTES;
    term->osc = g_realloc(term->osc, cap);
    term->osc_cap = cap;
  }
  term->osc[term->osc_len++] = (char)byte;
  term->osc[term->osc_len] = '\0';
}

static int art_parse_uint_field(const char **cursor, int *out) {
  const char *p = *cursor;
  if (*p < '0' || *p > '9') return 0;
  long value = 0;
  while (*p >= '0' && *p <= '9') {
    value = value * 10 + (*p - '0');
    if (value > 1000000) return 0;
    p++;
  }
  if (*p != ';') return 0;
  *out = (int)value;
  *cursor = p + 1;
  return 1;
}

static int art_parse_slot(const char *text, size_t length) {
  if (length == 6 && strncmp(text, "banner", 6) == 0) return 0;
  if (length == 6 && strncmp(text, "poster", 6) == 0) return 1;
  if (length == 1 && text[0] == '0') return 0;
  if (length == 1 && text[0] == '1') return 1;
  return -1;
}

/* Handle `777;art=...` commands: set an overlay or clear all / one slot. */
static void terminal_handle_art_osc(Terminal *term, const char *cmd) {
  if (strncmp(cmd, "clear", 5) == 0 && (cmd[5] == '\0' || cmd[5] == ';')) {
    if (cmd[5] == '\0') {
      art_overlay_clear_all(term);
    } else {
      const char *slot_text = cmd + 6;
      int slot = art_parse_slot(slot_text, strlen(slot_text));
      if (slot >= 0) art_overlay_clear_slot(term, slot);
    }
    return;
  }

  const char *semi = strchr(cmd, ';');
  if (semi == NULL) return;
  int slot = art_parse_slot(cmd, (size_t)(semi - cmd));
  if (slot < 0) return;

  const char *cursor = semi + 1;
  int col = 0, row = 0, width = 0, height = 0;
  if (!art_parse_uint_field(&cursor, &col) || !art_parse_uint_field(&cursor, &row) ||
      !art_parse_uint_field(&cursor, &width) || !art_parse_uint_field(&cursor, &height)) {
    return;
  }
  if (col > 8192 || row > 8192 || width < 1 || width > 4096 || height < 1 || height > 4096) return;

  gsize decoded_len = 0;
  guchar *decoded = g_base64_decode(cursor, &decoded_len);
  if (decoded == NULL) return;
  if (decoded_len < 4) {
    g_free(decoded);
    return;
  }
  int columns = ((int)decoded[0] << 8) | (int)decoded[1];
  int rows = ((int)decoded[2] << 8) | (int)decoded[3];
  gsize expected = 4 + (gsize)columns * (gsize)rows * 4;
  if (columns < 1 || columns > ART_MAX_COLUMNS || rows < 1 || rows > ART_MAX_ROWS ||
      (gsize)columns * (gsize)rows > ART_MAX_CELLS || decoded_len != expected) {
    g_free(decoded);
    return;
  }

  ArtOverlay *ov = &term->art[slot];
  g_free(ov->cells);
  ov->cells = g_malloc(expected - 4);
  memcpy(ov->cells, decoded + 4, expected - 4);
  g_free(decoded);
  ov->active = 1;
  ov->col = col;
  ov->row = row;
  ov->width = width;
  ov->height = height;
  ov->columns = columns;
  ov->rows = rows;
  ov->revision = ++term->art_revision_seq;
}

static void terminal_osc_dispatch(Terminal *term, const char *payload) {
  static const char accent_prefix[] = "777;accent=";
  static const char art_prefix[] = "777;art=";
  if (strncmp(payload, accent_prefix, sizeof(accent_prefix) - 1) == 0) {
    terminal_set_accent_hex(term, payload + sizeof(accent_prefix) - 1);
    return;
  }
  if (strncmp(payload, art_prefix, sizeof(art_prefix) - 1) == 0) {
    terminal_handle_art_osc(term, payload + sizeof(art_prefix) - 1);
  }
}

static void terminal_init(Terminal *term, int cols, int rows) {
  memset(term, 0, sizeof(*term));
  term->cols = cols;
  term->rows = rows;
  grid_init(&term->grid, cols, rows);
  grid_init(&term->display, cols, rows);
  terminal_reset_attrs(term);
  term->state = STATE_GROUND;
  term->accent_rgb[0] = (uint8_t)((DEFAULT_ACCENT_RGB >> 16) & 0xff);
  term->accent_rgb[1] = (uint8_t)((DEFAULT_ACCENT_RGB >> 8) & 0xff);
  term->accent_rgb[2] = (uint8_t)(DEFAULT_ACCENT_RGB & 0xff);
  term->accent_dirty = 0;
}

static void terminal_free(Terminal *term) {
  grid_free(&term->grid);
  grid_free(&term->display);
  g_free(term->osc);
  term->osc = NULL;
  for (int i = 0; i < ART_SLOTS; i++) {
    g_free(term->art[i].cells);
    term->art[i].cells = NULL;
  }
}

static void terminal_resize(Terminal *term, int cols, int rows) {
  if (cols == term->cols && rows == term->rows) return;
  term->cols = cols;
  term->rows = rows;
  grid_resize(&term->grid, cols, rows);
  grid_resize(&term->display, cols, rows);
  if (term->cursor_x > cols) term->cursor_x = cols;
  if (term->cursor_y >= rows) term->cursor_y = rows - 1;
  if (term->cursor_y < 0) term->cursor_y = 0;
}

/* Forward declaration for the CSI dispatcher (defined below). */
static void terminal_csi_dispatch(Terminal *term, char final, const char *params);

static void terminal_ground_byte(Terminal *term, uint8_t byte) {
  if (byte == 0x1b) {
    term->state = STATE_ESC;
    return;
  }
  if (byte < 0x20 || byte == 0x7f) {
    switch (byte) {
      case 0x07: break; /* BEL */
      case 0x08:
        if (term->cursor_x > 0) term->cursor_x--;
        if (term->cursor_x > term->cols) term->cursor_x = term->cols;
        break;
      case 0x09: {
        int next = (term->cursor_x / 8 + 1) * 8;
        if (next >= term->cols) next = term->cols - 1;
        term->cursor_x = next;
        break;
      }
      case 0x0a:
      case 0x0b:
      case 0x0c:
        terminal_linefeed(term);
        break;
      case 0x0d:
        term->cursor_x = 0;
        break;
      default: break;
    }
    return;
  }
  if (byte < 0x80) {
    terminal_put_codepoint(term, byte);
    return;
  }
  if ((byte & 0xe0) == 0xc0) {
    term->utf8_cp = byte & 0x1f;
    term->utf8_need = 1;
    term->state = STATE_UTF8;
  } else if ((byte & 0xf0) == 0xe0) {
    term->utf8_cp = byte & 0x0f;
    term->utf8_need = 2;
    term->state = STATE_UTF8;
  } else if ((byte & 0xf8) == 0xf0) {
    term->utf8_cp = byte & 0x07;
    term->utf8_need = 3;
    term->state = STATE_UTF8;
  } else {
    terminal_put_codepoint(term, 0xfffd);
  }
}

static void terminal_esc_byte(Terminal *term, uint8_t byte) {
  switch (byte) {
    case '[':
      term->csi_len = 0;
      term->state = STATE_CSI;
      return;
    case ']':
      terminal_osc_reset(term);
      term->state = STATE_OSC;
      return;
    case 'P':
    case '^':
    case '_':
      term->state = STATE_STRING;
      return;
    case '(':
    case ')':
    case '*':
    case '+':
      term->state = STATE_CHARSET;
      return;
    case '7':
      term->saved_x = term->cursor_x;
      term->saved_y = term->cursor_y;
      break;
    case '8':
      term->cursor_x = term->saved_x;
      term->cursor_y = term->saved_y;
      break;
    case 'D':
      terminal_linefeed(term);
      break;
    case 'E':
      term->cursor_x = 0;
      terminal_linefeed(term);
      break;
    case 'c':
      grid_clear(&term->grid, color_default());
      terminal_reset_attrs(term);
      art_overlay_clear_all(term);
      term->cursor_x = 0;
      term->cursor_y = 0;
      term->sync_active = 0;
      term->mouse_1000 = 0;
      term->mouse_1006 = 0;
      break;
    default:
      break;
  }
  term->state = STATE_GROUND;
}

static void terminal_feed(Terminal *term, const uint8_t *data, size_t len) {
  for (size_t i = 0; i < len; i++) {
    uint8_t byte = data[i];
    switch (term->state) {
      case STATE_GROUND:
        terminal_ground_byte(term, byte);
        break;
      case STATE_UTF8:
        if ((byte & 0xc0) == 0x80) {
          term->utf8_cp = (term->utf8_cp << 6) | (uint32_t)(byte & 0x3f);
          term->utf8_need--;
          if (term->utf8_need == 0) {
            uint32_t cp = term->utf8_cp;
            term->state = STATE_GROUND;
            if (cp == 0 || (cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) cp = 0xfffd;
            terminal_put_codepoint(term, cp);
          }
        } else {
          term->state = STATE_GROUND;
          terminal_put_codepoint(term, 0xfffd);
          terminal_ground_byte(term, byte);
        }
        break;
      case STATE_ESC:
        terminal_esc_byte(term, byte);
        break;
      case STATE_CSI:
        if (byte >= 0x40 && byte <= 0x7e) {
          term->csi[term->csi_len] = '\0';
          char final = (char)byte;
          term->state = STATE_GROUND;
          terminal_csi_dispatch(term, final, term->csi);
        } else if (byte >= 0x20 && byte <= 0x3f) {
          if (term->csi_len < (int)sizeof(term->csi) - 1) {
            term->csi[term->csi_len++] = (char)byte;
          } else {
            term->csi_len = 0;
            term->state = STATE_GROUND;
          }
        } else if (byte == 0x1b) {
          term->state = STATE_ESC;
        } else if (byte == 0x18 || byte == 0x1a) {
          term->state = STATE_GROUND;
        }
        break;
      case STATE_OSC:
        if (byte == 0x07) {
          if (!term->osc_overflow && term->osc != NULL) {
            term->osc[term->osc_len] = '\0';
            terminal_osc_dispatch(term, term->osc);
          }
          term->state = STATE_GROUND;
        } else if (byte == 0x1b) {
          term->state = STATE_OSC_ESC;
        } else {
          terminal_osc_append(term, byte);
        }
        break;
      case STATE_OSC_ESC:
        if (byte == '\\') {
          if (!term->osc_overflow && term->osc != NULL) {
            term->osc[term->osc_len] = '\0';
            terminal_osc_dispatch(term, term->osc);
          }
          term->state = STATE_GROUND;
        } else {
          term->state = STATE_OSC;
        }
        break;
      case STATE_CHARSET:
        term->state = STATE_GROUND;
        break;
      case STATE_STRING:
        if (byte == 0x1b) term->state = STATE_STRING_ESC;
        else if (byte == 0x07) term->state = STATE_GROUND;
        break;
      case STATE_STRING_ESC:
        term->state = (byte == '\\') ? STATE_GROUND : STATE_STRING;
        break;
    }
  }
  if (!term->sync_active) term->need_present = 1;
}

/* ------------------------------------------------------------------------- */
/* CSI dispatch                                                              */
/* ------------------------------------------------------------------------- */

static int parse_csi_ints(const char *text, int *values, int max_values) {
  int count = 0;
  const char *p = text;
  while (*p && count < max_values) {
    if (*p == ';') {
      values[count++] = 0;
      p++;
      continue;
    }
    if (*p < '0' || *p > '9') {
      p++;
      continue;
    }
    int value = 0;
    while (*p >= '0' && *p <= '9') {
      value = value * 10 + (*p - '0');
      if (value > 1000000) value = 1000000;
      p++;
    }
    values[count++] = value;
    if (*p == ';') p++;
  }
  if (count == 0) {
    values[0] = 0;
    count = 1;
  }
  return count;
}

static uint16_t clamp_color_index(int value) {
  if (value < 0) return 0;
  if (255 < value) return 255;
  return (uint16_t)value;
}

static void terminal_apply_sgr(Terminal *term, const int *params, int count) {
  if (count == 1 && params[0] == 0) {
    terminal_reset_attrs(term);
    return;
  }
  for (int i = 0; i < count; i++) {
    int code = params[i];
    switch (code) {
      case 0:
        terminal_reset_attrs(term);
        break;
      case 1:
        term->bold = 1;
        break;
      case 22:
        term->bold = 0;
        break;
      case 30: case 31: case 32: case 33: case 34: case 35: case 36: case 37:
        term->fg = color_index((uint16_t)(code - 30));
        break;
      case 39:
        term->fg = color_default();
        break;
      case 40: case 41: case 42: case 43: case 44: case 45: case 46: case 47:
        term->bg = color_index((uint16_t)(code - 40));
        break;
      case 49:
        term->bg = color_default();
        break;
      case 90: case 91: case 92: case 93: case 94: case 95: case 96: case 97:
        term->fg = color_index((uint16_t)(code - 90 + 8));
        break;
      case 100: case 101: case 102: case 103: case 104: case 105: case 106: case 107:
        term->bg = color_index((uint16_t)(code - 100 + 8));
        break;
      case 38:
        if (i + 2 < count && params[i + 1] == 5) {
          term->fg = color_index(clamp_color_index(params[i + 2]));
          i += 2;
        } else if (i + 4 < count && params[i + 1] == 2) {
          term->fg = color_rgb((uint8_t)clamp_color_index(params[i + 2]),
                               (uint8_t)clamp_color_index(params[i + 3]),
                               (uint8_t)clamp_color_index(params[i + 4]));
          i += 4;
        } else {
          i = count;
        }
        break;
      case 48:
        if (i + 2 < count && params[i + 1] == 5) {
          term->bg = color_index(clamp_color_index(params[i + 2]));
          i += 2;
        } else if (i + 4 < count && params[i + 1] == 2) {
          term->bg = color_rgb((uint8_t)clamp_color_index(params[i + 2]),
                               (uint8_t)clamp_color_index(params[i + 3]),
                               (uint8_t)clamp_color_index(params[i + 4]));
          i += 4;
        } else {
          i = count;
        }
        break;
      default:
        break;
    }
  }
}

static void terminal_csi_dispatch(Terminal *term, char final, const char *params) {
  int values[32];
  int count;

  if (params[0] == '?') {
    count = parse_csi_ints(params + 1, values, 32);
    int enable = final == 'h';
    if (final != 'h' && final != 'l') return;
    for (int i = 0; i < count; i++) {
      int mode = values[i];
      if (mode == 1000) {
        term->mouse_1000 = enable ? 1 : 0;
      } else if (mode == 1006) {
        term->mouse_1006 = enable ? 1 : 0;
      } else if (mode == 1049 || mode == 1047 || mode == 47) {
        art_overlay_clear_all(term);
        if (enable) {
          grid_clear(&term->grid, color_default());
          term->cursor_x = 0;
          term->cursor_y = 0;
          term->saved_x = 0;
          term->saved_y = 0;
          terminal_reset_attrs(term);
        }
      } else if (mode == 2026) {
        term->sync_active = enable ? 1 : 0;
        if (enable) {
          term->need_present = 0;
        } else {
          term->need_present = 1;
        }
      }
    }
    return;
  }

  if (params[0] == '>' || params[0] == '<' || params[0] == '=') return;
  count = parse_csi_ints(params, values, 32);

  switch (final) {
    case 'm':
      terminal_apply_sgr(term, values, count);
      break;
    case 'H':
    case 'f': {
      int row = (count >= 1 && values[0] > 0) ? values[0] : 1;
      int col = (count >= 2 && values[1] > 0) ? values[1] : 1;
      term->cursor_y = row - 1;
      term->cursor_x = col - 1;
      if (term->cursor_y >= term->rows) term->cursor_y = term->rows - 1;
      if (term->cursor_y < 0) term->cursor_y = 0;
      if (term->cursor_x >= term->cols) term->cursor_x = term->cols - 1;
      if (term->cursor_x < 0) term->cursor_x = 0;
      break;
    }
    case 'A': {
      int n = values[0] > 0 ? values[0] : 1;
      term->cursor_y -= n;
      if (term->cursor_y < 0) term->cursor_y = 0;
      break;
    }
    case 'B': {
      int n = values[0] > 0 ? values[0] : 1;
      term->cursor_y += n;
      if (term->cursor_y >= term->rows) term->cursor_y = term->rows - 1;
      break;
    }
    case 'C': {
      int n = values[0] > 0 ? values[0] : 1;
      term->cursor_x += n;
      if (term->cursor_x >= term->cols) term->cursor_x = term->cols - 1;
      break;
    }
    case 'D': {
      int n = values[0] > 0 ? values[0] : 1;
      term->cursor_x -= n;
      if (term->cursor_x < 0) term->cursor_x = 0;
      break;
    }
    case 'E': {
      int n = values[0] > 0 ? values[0] : 1;
      term->cursor_x = 0;
      term->cursor_y += n;
      if (term->cursor_y >= term->rows) term->cursor_y = term->rows - 1;
      break;
    }
    case 'F': {
      int n = values[0] > 0 ? values[0] : 1;
      term->cursor_x = 0;
      term->cursor_y -= n;
      if (term->cursor_y < 0) term->cursor_y = 0;
      break;
    }
    case 'G':
    case '`': {
      int col = values[0] > 0 ? values[0] : 1;
      term->cursor_x = col - 1;
      if (term->cursor_x >= term->cols) term->cursor_x = term->cols - 1;
      if (term->cursor_x < 0) term->cursor_x = 0;
      break;
    }
    case 'd': {
      int row = values[0] > 0 ? values[0] : 1;
      term->cursor_y = row - 1;
      if (term->cursor_y >= term->rows) term->cursor_y = term->rows - 1;
      if (term->cursor_y < 0) term->cursor_y = 0;
      break;
    }
    case 'J':
      terminal_erase_display(term, values[0]);
      break;
    case 'K': {
      int mode = values[0];
      if (mode == 0) {
        terminal_clear_line(term, term->cursor_y, term->cursor_x, term->cols, term->bg);
      } else if (mode == 1) {
        terminal_clear_line(term, term->cursor_y, 0, term->cursor_x + 1, term->bg);
      } else if (mode == 2) {
        terminal_clear_line(term, term->cursor_y, 0, term->cols, term->bg);
      }
      break;
    }
    case 's':
      term->saved_x = term->cursor_x;
      term->saved_y = term->cursor_y;
      break;
    case 'u':
      term->cursor_x = term->saved_x;
      term->cursor_y = term->saved_y;
      if (term->cursor_x > term->cols) term->cursor_x = term->cols;
      if (term->cursor_y >= term->rows) term->cursor_y = term->rows - 1;
      if (term->cursor_y < 0) term->cursor_y = 0;
      break;
    default:
      break;
  }
}

/* ------------------------------------------------------------------------- */
/* Window host application                                                   */
/* ------------------------------------------------------------------------- */

typedef struct {
  cairo_surface_t *surface;
  int width;
  int height;
  uint32_t revision;
} ArtCache;

typedef struct {
  GtkWidget *window;
  GtkWidget *area;
  GtkWidget *header;
  GtkWidget *brand;
  PangoLayout *layout;
  PangoFontDescription *font_normal;
  PangoFontDescription *font_bold;
  PangoFontDescription *font_art;
  int cell_w;
  int cell_h;
  int baseline_offset;
  int art_cell_w;
  int art_cell_h;
  int art_baseline_offset;
  ArtCache art_cache[ART_SLOTS];
  Terminal term;
  int master_fd;
  GIOChannel *pty_channel;
  guint pty_watch;
  guint child_watch;
  guint kill_timeout;
  guint quit_timeout;
  pid_t child_pid;
  int child_running;
  int closing;
  int exit_code;
  int button_down[4];
  double scroll_x;
  double scroll_y;
  int window_shown;
  int got_pty_data;
  int ready_sent;
} App;

static void xterm_rgb(uint16_t index, gboolean foreground, double *r, double *g, double *b) {
  static const double base[16][3] = {
    {0.00, 0.00, 0.00}, {0.80, 0.19, 0.19}, {0.05, 0.74, 0.47}, {0.90, 0.90, 0.06},
    {0.14, 0.45, 0.78}, {0.74, 0.25, 0.74}, {0.07, 0.66, 0.80}, {0.90, 0.90, 0.90},
    {0.40, 0.40, 0.40}, {0.95, 0.30, 0.30}, {0.14, 0.82, 0.55}, {0.96, 0.96, 0.26},
    {0.23, 0.56, 0.92}, {0.84, 0.44, 0.84}, {0.16, 0.72, 0.86}, {1.00, 1.00, 1.00},
  };
  static const double levels[6] = {0.0, 95.0 / 255.0, 135.0 / 255.0, 175.0 / 255.0, 215.0 / 255.0, 1.0};

  (void)foreground;
  if (index < 16) {
    *r = base[index][0]; *g = base[index][1]; *b = base[index][2];
    return;
  }
  if (index < 232) {
    int n = (int)index - 16;
    *r = levels[n / 36];
    *g = levels[(n / 6) % 6];
    *b = levels[n % 6];
    return;
  }
  double gray = (8.0 + 10.0 * (double)(index - 232)) / 255.0;
  *r = gray; *g = gray; *b = gray;
}

static void resolve_color(TermColor color, gboolean foreground, double *r, double *g, double *b) {
  if (color.mode == 2) {
    *r = (double)color.r / 255.0;
    *g = (double)color.g / 255.0;
    *b = (double)color.b / 255.0;
    return;
  }
  if (color.mode == 1) {
    xterm_rgb(color.index, foreground, r, g, b);
    return;
  }
  if (foreground) {
    *r = 0.84; *g = 0.84; *b = 0.84;
  } else {
    *r = 0.0; *g = 0.0; *b = 0.0;
  }
}

static void set_term_color(cairo_t *cr, TermColor color, gboolean foreground) {
  double r, g, b;
  resolve_color(color, foreground, &r, &g, &b);
  cairo_set_source_rgb(cr, r, g, b);
}

static void grid_origin(App *app, int widget_width, int widget_height, int *ox, int *oy) {
  int width = app->term.cols * app->cell_w;
  int height = app->term.rows * app->cell_h;
  *ox = (widget_width - width) / 2;
  *oy = (widget_height - height) / 2;
  if (*ox < 0) *ox = 0;
  if (*oy < 0) *oy = 0;
}

static void draw_layout(App *app, cairo_t *cr, int col, int row, int origin_x, int origin_y,
                        TermColor fg, gboolean bold, int text_len) {
  PangoLayout *layout = app->layout;
  pango_layout_set_font_description(layout, bold ? app->font_bold : app->font_normal);
  (void)text_len;
  int baseline_units = pango_layout_get_baseline(layout);
  double baseline_y = (double)(origin_y + row * app->cell_h + app->baseline_offset);
  double layout_y = baseline_y - (double)baseline_units / (double)PANGO_SCALE;
  set_term_color(cr, fg, TRUE);
  cairo_move_to(cr, (double)(origin_x + col * app->cell_w), layout_y);
  pango_cairo_show_layout(cr, layout);
}

static void draw_single_glyph(App *app, cairo_t *cr, uint32_t cp, int col, int row,
                              int origin_x, int origin_y, TermColor fg, gboolean bold) {
  char text[8];
  int len = g_unichar_to_utf8((gunichar)cp, text);
  text[len] = '\0';
  pango_layout_set_text(app->layout, text, len);
  draw_layout(app, cr, col, row, origin_x, origin_y, fg, bold, len);
}

static void draw_ascii_run(App *app, cairo_t *cr, int start_col, int end_col, int row,
                           int origin_x, int origin_y, TermColor fg, gboolean bold) {
  char text[520];
  int len = 0;
  for (int x = start_col; x < end_col && len < (int)sizeof(text) - 1; x++) {
    Cell *cell = grid_at(&app->term.display, x, row);
    uint32_t cp = cell->cp;
    if (cp < 0x20 || cp > 0x7e) cp = ' ';
    text[len++] = (char)cp;
  }
  text[len] = '\0';
  pango_layout_set_text(app->layout, text, len);
  draw_layout(app, cr, start_col, row, origin_x, origin_y, fg, bold, len);
}

/* Downsample nearest-neighbour and paint one artwork overlay into a cache surface. */
static cairo_surface_t *render_art_surface(App *app, const ArtOverlay *ov, int width, int height) {
  cairo_surface_t *surface = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, width, height);
  cairo_t *cr = cairo_create(surface);
  cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
  cairo_set_source_rgba(cr, 0.0, 0.0, 0.0, 0.0);
  cairo_paint(cr);
  cairo_set_operator(cr, CAIRO_OPERATOR_OVER);

  int cw = app->art_cell_w > 0 ? app->art_cell_w : 4;
  int ch = app->art_cell_h > 0 ? app->art_cell_h : 8;
  int max_cols = width / cw;
  int max_rows = height / ch;
  if (ov->columns > 0 && ov->rows > 0 && ov->cells != NULL && max_cols >= 1 && max_rows >= 1) {
    double aspect = (double)ov->rows / (double)ov->columns;
    int cols = max_cols;
    int rows = (int)(cols * aspect + 0.5);
    if (rows < 1) rows = 1;
    if (rows > max_rows) {
      rows = max_rows;
      cols = (int)((double)rows / aspect + 0.5);
      if (cols < 1) cols = 1;
    }
    if (cols > max_cols) cols = max_cols;
    if (rows > max_rows) rows = max_rows;

    int off_x = (width - cols * cw) / 2;
    int off_y = (height - rows * ch) / 2;
    if (off_x < 0) off_x = 0;
    if (off_y < 0) off_y = 0;

    PangoLayout *layout = app->layout;
    pango_layout_set_font_description(layout, app->font_art);
    pango_layout_set_single_paragraph_mode(layout, TRUE);
    pango_layout_set_text(layout, "M", -1);
    double layout_y_offset = (double)pango_layout_get_baseline(layout) / (double)PANGO_SCALE;

    for (int y = 0; y < rows; y++) {
      int sy = (int)(((double)y + 0.5) * (double)ov->rows / (double)rows);
      if (sy < 0) sy = 0;
      if (sy >= ov->rows) sy = ov->rows - 1;
      const uint8_t *src_row = ov->cells + (size_t)sy * (size_t)ov->columns * 4;
      for (int x = 0; x < cols; x++) {
        int sx = (int)(((double)x + 0.5) * (double)ov->columns / (double)cols);
        if (sx < 0) sx = 0;
        if (sx >= ov->columns) sx = ov->columns - 1;
        const uint8_t *cell = src_row + (size_t)sx * 4;
        int ch_code = cell[3];
        if (ch_code <= 0x20 || ch_code > 0x7e) continue;
        char text[2];
        text[0] = (char)ch_code;
        text[1] = '\0';
        pango_layout_set_text(layout, text, 1);
        cairo_set_source_rgb(cr, (double)cell[0] / 255.0, (double)cell[1] / 255.0,
                             (double)cell[2] / 255.0);
        double baseline_y = (double)(off_y + y * ch + app->art_baseline_offset);
        double layout_y = baseline_y - layout_y_offset;
        cairo_move_to(cr, (double)(off_x + x * cw), layout_y);
        pango_cairo_show_layout(cr, layout);
      }
    }
  }

  cairo_destroy(cr);
  return surface;
}

static void draw_art_overlays(App *app, cairo_t *cr, int origin_x, int origin_y) {
  for (int slot = 0; slot < ART_SLOTS; slot++) {
    ArtOverlay *ov = &app->term.art[slot];
    if (!ov->active) continue;
    int rx = origin_x + ov->col * app->cell_w;
    int ry = origin_y + ov->row * app->cell_h;
    int rw = ov->width * app->cell_w;
    int rh = ov->height * app->cell_h;
    if (rw <= 0 || rh <= 0) continue;

    ArtCache *cache = &app->art_cache[slot];
    if (cache->surface == NULL || cache->revision != ov->revision || cache->width != rw ||
        cache->height != rh) {
      if (cache->surface != NULL) cairo_surface_destroy(cache->surface);
      cache->surface = render_art_surface(app, ov, rw, rh);
      cache->width = rw;
      cache->height = rh;
      cache->revision = ov->revision;
    }
    if (cache->surface == NULL) continue;

    cairo_save(cr);
    cairo_rectangle(cr, rx, ry, rw, rh);
    cairo_clip(cr);
    cairo_set_source_surface(cr, cache->surface, rx, ry);
    cairo_paint(cr);
    cairo_restore(cr);
  }
}

static gboolean on_draw(GtkWidget *widget, cairo_t *cr, gpointer data) {
  App *app = data;
  int width = gtk_widget_get_allocated_width(widget);
  int height = gtk_widget_get_allocated_height(widget);

  cairo_set_source_rgb(cr, 0.0, 0.0, 0.0);
  cairo_paint(cr);

  Grid *grid = &app->term.display;
  int origin_x, origin_y;
  grid_origin(app, width, height, &origin_x, &origin_y);
  int grid_w = grid->cols * app->cell_w;
  int grid_h = grid->rows * app->cell_h;

  cairo_save(cr);
  cairo_rectangle(cr, origin_x, origin_y, grid_w, grid_h);
  cairo_clip(cr);

  for (int row = 0; row < grid->rows; row++) {
    int y0 = origin_y + row * app->cell_h;

    /* Background runs */
    int x = 0;
    while (x < grid->cols) {
      TermColor bg = grid_at(grid, x, row)->bg;
      int start = x;
      while (x < grid->cols && color_equal(grid_at(grid, x, row)->bg, bg)) x++;
      double r, g, b;
      resolve_color(bg, FALSE, &r, &g, &b);
      if (r > 0.0 || g > 0.0 || b > 0.0) {
        cairo_set_source_rgb(cr, r, g, b);
        cairo_rectangle(cr, origin_x + start * app->cell_w, y0,
                        (x - start) * app->cell_w, app->cell_h);
        cairo_fill(cr);
      }
    }

    /* Text runs: batch printable ASCII with identical style, single-draw symbols. */
    x = 0;
    while (x < grid->cols) {
      Cell *cell = grid_at(grid, x, row);
      if (cell->cp == 0 || cell->cp == CONT_CP || cell->cp == ' ') {
        x++;
        continue;
      }
      if (cell->cp >= 0x21 && cell->cp <= 0x7e && cell->width == 1) {
        TermColor fg = cell->fg;
        gboolean bold = cell->bold != 0;
        int start = x;
        x++;
        while (x < grid->cols) {
          Cell *next = grid_at(grid, x, row);
          if (next->cp < 0x21 || next->cp > 0x7e || next->width != 1 ||
              !color_equal(next->fg, fg) || (next->bold != 0) != bold) {
            break;
          }
          x++;
        }
        int run_len = x - start;
        while (run_len > 0) {
          int chunk = run_len > 480 ? 480 : run_len;
          draw_ascii_run(app, cr, x - run_len, x - run_len + chunk, row,
                         origin_x, origin_y, fg, bold);
          run_len -= chunk;
        }
      } else {
        draw_single_glyph(app, cr, cell->cp, x, row, origin_x, origin_y,
                          cell->fg, cell->bold != 0);
        x += cell->width == 2 ? 2 : 1;
      }
    }
  }

  draw_art_overlays(app, cr, origin_x, origin_y);
  cairo_restore(cr);
  return TRUE;
}

/* ------------------------------------------------------------------------- */
/* PTY input/output                                                          */
/* ------------------------------------------------------------------------- */

static void write_pty(App *app, const char *data, size_t len) {
  if (app->master_fd < 0 || len == 0) return;
  size_t offset = 0;
  int retries = 0;
  while (offset < len) {
    ssize_t written = write(app->master_fd, data + offset, len - offset);
    if (written > 0) {
      offset += (size_t)written;
      retries = 0;
    } else if (written < 0 && errno == EINTR) {
      continue;
    } else if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      if (++retries > 400) break;
      g_usleep(500);
    } else {
      break;
    }
  }
}

static void write_pty_string(App *app, const char *text) {
  write_pty(app, text, strlen(text));
}

static void update_pty_size(App *app) {
  if (app->master_fd < 0) return;
  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_row = (unsigned short)app->term.rows;
  ws.ws_col = (unsigned short)app->term.cols;
  ws.ws_xpixel = (unsigned short)(app->term.cols * app->cell_w);
  ws.ws_ypixel = (unsigned short)(app->term.rows * app->cell_h);
  if (ioctl(app->master_fd, TIOCSWINSZ, &ws) < 0) {
    /* The child watch will notice if the PTY disappeared. */
  }
}

static void maybe_send_ready(App *app) {
  if (app->ready_sent || !app->window_shown || !app->got_pty_data) return;
  app->ready_sent = 1;
  if (fprintf(stdout, "READY\n") > 0) fflush(stdout);
  int devnull = open("/dev/null", O_WRONLY);
  if (devnull >= 0) {
    dup2(devnull, STDOUT_FILENO);
    close(devnull);
  }
}

/* ------------------------------------------------------------------------- */
/* Mouse and keyboard forwarding                                             */
/* ------------------------------------------------------------------------- */

static gboolean mouse_tracking_enabled(const App *app) {
  return app->term.mouse_1000 && app->term.mouse_1006;
}

static gboolean mouse_grid_position(App *app, double x, double y, int *col, int *row) {
  int width = gtk_widget_get_allocated_width(app->area);
  int height = gtk_widget_get_allocated_height(app->area);
  int origin_x, origin_y;
  grid_origin(app, width, height, &origin_x, &origin_y);
  double grid_w = (double)app->term.cols * app->cell_w;
  double grid_h = (double)app->term.rows * app->cell_h;
  if (x < origin_x || y < origin_y || x >= origin_x + grid_w || y >= origin_y + grid_h) return FALSE;
  int c = (int)((x - origin_x) / app->cell_w);
  int r = (int)((y - origin_y) / app->cell_h);
  if (c < 0) c = 0;
  if (r < 0) r = 0;
  if (c >= app->term.cols) c = app->term.cols - 1;
  if (r >= app->term.rows) r = app->term.rows - 1;
  *col = c;
  *row = r;
  return TRUE;
}

static void send_sgr_mouse(App *app, int code, char final, double x, double y) {
  int col, row;
  if (!mouse_grid_position(app, x, y, &col, &row)) return;
  char sequence[64];
  int len = g_snprintf(sequence, sizeof(sequence), "\x1b[<%d;%d;%d%c", code, col + 1, row + 1, final);
  write_pty(app, sequence, (size_t)len);
}

static void send_wheel(App *app, int code, double x, double y) {
  send_sgr_mouse(app, code, 'M', x, y);
  send_sgr_mouse(app, code, 'm', x, y);
}

static gboolean on_button_press(GtkWidget *widget, GdkEventButton *event, gpointer data) {
  App *app = data;
  (void)widget;
  if (!mouse_tracking_enabled(app)) return TRUE;
  if (event->type != GDK_BUTTON_PRESS) return TRUE;
  if (event->button < 1 || event->button > 3) return TRUE;
  int code = (int)event->button - 1;
  int col, row;
  if (!mouse_grid_position(app, event->x, event->y, &col, &row)) return TRUE;
  char sequence[64];
  int len = g_snprintf(sequence, sizeof(sequence), "\x1b[<%d;%d;%dM", code, col + 1, row + 1);
  write_pty(app, sequence, (size_t)len);
  app->button_down[event->button] = 1;
  return TRUE;
}

static gboolean on_button_release(GtkWidget *widget, GdkEventButton *event, gpointer data) {
  App *app = data;
  (void)widget;
  if (!mouse_tracking_enabled(app)) return TRUE;
  if (event->button < 1 || event->button > 3) return TRUE;
  if (!app->button_down[event->button]) return TRUE;
  app->button_down[event->button] = 0;
  int code = (int)event->button - 1;
  int col, row;
  if (!mouse_grid_position(app, event->x, event->y, &col, &row)) return TRUE;
  char sequence[64];
  int len = g_snprintf(sequence, sizeof(sequence), "\x1b[<%d;%d;%dm", code, col + 1, row + 1);
  write_pty(app, sequence, (size_t)len);
  return TRUE;
}

static gboolean on_scroll(GtkWidget *widget, GdkEventScroll *event, gpointer data) {
  App *app = data;
  (void)widget;
  if (!mouse_tracking_enabled(app)) return TRUE;
  int code = 0;
  if (event->direction == GDK_SCROLL_UP) code = 64;
  else if (event->direction == GDK_SCROLL_DOWN) code = 65;
  else if (event->direction == GDK_SCROLL_LEFT) code = 66;
  else if (event->direction == GDK_SCROLL_RIGHT) code = 67;
  else if (event->direction == GDK_SCROLL_SMOOTH) {
    app->scroll_x += event->delta_x;
    app->scroll_y += event->delta_y;
    int emitted = 0;
    while (app->scroll_y >= 1.0 && emitted < 6) {
      send_wheel(app, 65, event->x, event->y);
      app->scroll_y -= 1.0;
      emitted++;
    }
    while (app->scroll_y <= -1.0 && emitted < 6) {
      send_wheel(app, 64, event->x, event->y);
      app->scroll_y += 1.0;
      emitted++;
    }
    return TRUE;
  }
  if (code != 0) send_wheel(app, code, event->x, event->y);
  return TRUE;
}

static void paste_clipboard(App *app) {
  GtkClipboard *clipboard = gtk_clipboard_get(GDK_SELECTION_CLIPBOARD);
  gchar *text = gtk_clipboard_wait_for_text(clipboard);
  if (text != NULL) {
    write_pty(app, text, strlen(text));
    g_free(text);
  }
}

static gboolean on_key_press(GtkWidget *widget, GdkEventKey *event, gpointer data) {
  App *app = data;
  (void)widget;
  guint keyval = event->keyval;
  GdkModifierType state = (GdkModifierType)(event->state & gtk_accelerator_get_default_mod_mask());
  gboolean ctrl = (state & GDK_CONTROL_MASK) != 0;
  gboolean alt = (state & GDK_MOD1_MASK) != 0;
  gboolean shift = (state & GDK_SHIFT_MASK) != 0;
  gboolean super = (state & (GDK_SUPER_MASK | GDK_META_MASK | GDK_HYPER_MASK)) != 0;

  if (super) return TRUE;

  /* Modifier keys alone are consumed by GTK. */
  switch (keyval) {
    case GDK_KEY_Shift_L: case GDK_KEY_Shift_R:
    case GDK_KEY_Control_L: case GDK_KEY_Control_R:
    case GDK_KEY_Alt_L: case GDK_KEY_Alt_R:
    case GDK_KEY_Meta_L: case GDK_KEY_Meta_R:
    case GDK_KEY_Super_L: case GDK_KEY_Super_R:
    case GDK_KEY_Hyper_L: case GDK_KEY_Hyper_R:
    case GDK_KEY_Caps_Lock: case GDK_KEY_Num_Lock:
      return TRUE;
    default:
      break;
  }

  if (ctrl && (keyval == GDK_KEY_v || keyval == GDK_KEY_V)) {
    paste_clipboard(app);
    return TRUE;
  }

  const char *special = NULL;
  char special_buf[16];
  switch (keyval) {
    case GDK_KEY_Return:
    case GDK_KEY_KP_Enter:
      special = "\r";
      break;
    case GDK_KEY_Escape:
      special = "\x1b";
      break;
    case GDK_KEY_BackSpace:
      special = "\x7f";
      break;
    case GDK_KEY_Tab:
      special = shift ? "\x1b[Z" : "\t";
      break;
    case GDK_KEY_ISO_Left_Tab:
      special = "\x1b[Z";
      break;
    case GDK_KEY_Up:
    case GDK_KEY_KP_Up:
      special = "\x1b[A";
      break;
    case GDK_KEY_Down:
    case GDK_KEY_KP_Down:
      special = "\x1b[B";
      break;
    case GDK_KEY_Right:
    case GDK_KEY_KP_Right:
      special = "\x1b[C";
      break;
    case GDK_KEY_Left:
    case GDK_KEY_KP_Left:
      special = "\x1b[D";
      break;
    case GDK_KEY_Home:
    case GDK_KEY_KP_Home:
      special = "\x1b[H";
      break;
    case GDK_KEY_End:
    case GDK_KEY_KP_End:
      special = "\x1b[F";
      break;
    case GDK_KEY_Insert:
    case GDK_KEY_KP_Insert:
      special = "\x1b[2~";
      break;
    case GDK_KEY_Delete:
    case GDK_KEY_KP_Delete:
      special = "\x1b[3~";
      break;
    case GDK_KEY_Page_Up:
    case GDK_KEY_KP_Page_Up:
      special = "\x1b[5~";
      break;
    case GDK_KEY_Page_Down:
    case GDK_KEY_KP_Page_Down:
      special = "\x1b[6~";
      break;
    case GDK_KEY_F1: special = "\x1bOP"; break;
    case GDK_KEY_F2: special = "\x1bOQ"; break;
    case GDK_KEY_F3: special = "\x1bOR"; break;
    case GDK_KEY_F4: special = "\x1bOS"; break;
    case GDK_KEY_F5: special = "\x1b[15~"; break;
    case GDK_KEY_F6: special = "\x1b[17~"; break;
    case GDK_KEY_F7: special = "\x1b[18~"; break;
    case GDK_KEY_F8: special = "\x1b[19~"; break;
    case GDK_KEY_F9: special = "\x1b[20~"; break;
    case GDK_KEY_F10: special = "\x1b[21~"; break;
    case GDK_KEY_F11: special = "\x1b[23~"; break;
    case GDK_KEY_F12: special = "\x1b[24~"; break;
    default:
      break;
  }
  if (special != NULL) {
    if (alt) {
      int len = g_snprintf(special_buf, sizeof(special_buf), "\x1b%s", special);
      write_pty(app, special_buf, (size_t)len);
    } else {
      write_pty_string(app, special);
    }
    return TRUE;
  }

  if (ctrl) {
    gunichar uc = gdk_keyval_to_unicode(gdk_keyval_to_lower(keyval));
    char out[3];
    int len = 0;
    if (uc >= 'a' && uc <= 'z') {
      out[len++] = (char)(uc - 'a' + 1);
    } else if (uc == ' ') {
      out[len++] = '\0';
    } else if (uc == '[') {
      out[len++] = 0x1b;
    } else if (uc == '\\') {
      out[len++] = 0x1c;
    } else if (uc == ']') {
      out[len++] = 0x1d;
    } else if (uc == '^') {
      out[len++] = 0x1e;
    } else if (uc == '_') {
      out[len++] = 0x1f;
    } else if (uc == '?') {
      out[len++] = 0x7f;
    }
    if (len > 0) {
      if (alt) write_pty_string(app, "\x1b");
      write_pty(app, out, (size_t)len);
    }
    return TRUE;
  }

  gunichar uc = gdk_keyval_to_unicode(keyval);
  if (uc >= 0x20 && uc != 0x7f) {
    char utf8[8];
    int len = g_unichar_to_utf8(uc, utf8);
    if (alt) write_pty_string(app, "\x1b");
    write_pty(app, utf8, (size_t)len);
  }
  return TRUE;
}

/* ------------------------------------------------------------------------- */
/* Window setup and lifecycle                                                */
/* ------------------------------------------------------------------------- */

static void on_area_size_allocate(GtkWidget *widget, GdkRectangle *allocation, gpointer data) {
  App *app = data;
  int cols = (allocation->width - PAD_X * 2) / app->cell_w;
  int rows = (allocation->height - PAD_Y * 2) / app->cell_h;
  if (cols < MIN_COLS) cols = MIN_COLS;
  if (rows < MIN_ROWS) rows = MIN_ROWS;
  if (cols != app->term.cols || rows != app->term.rows) {
    terminal_resize(&app->term, cols, rows);
    grid_copy(&app->term.display, &app->term.grid);
    app->term.need_present = 0;
    update_pty_size(app);
  }
  gtk_widget_queue_draw(widget);
}

static gboolean on_pty_ready(GIOChannel *source, GIOCondition condition, gpointer data) {
  App *app = data;
  gboolean got_any = FALSE;

  for (;;) {
    uint8_t buffer[32768];
    gsize bytes_read = 0;
    GError *error = NULL;
    GIOStatus status = g_io_channel_read_chars(source, (gchar *)buffer, sizeof(buffer),
                                               &bytes_read, &error);
    if (error != NULL) g_error_free(error);
    if (status == G_IO_STATUS_NORMAL && bytes_read > 0) {
      got_any = TRUE;
      terminal_feed(&app->term, buffer, bytes_read);
    } else if (status == G_IO_STATUS_AGAIN) {
      break;
    } else {
      break;
    }
  }

  if (got_any) {
    app->got_pty_data = 1;
    if (app->term.accent_dirty && app->brand != NULL) {
      uint8_t *accent = app->term.accent_rgb;
      char markup[128];
      snprintf(markup, sizeof(markup),
               "<span foreground=\"#%02x%02x%02x\">\xe2\x97\x86</span>  OpenLauncher",
               accent[0], accent[1], accent[2]);
      gtk_label_set_markup(GTK_LABEL(app->brand), markup);
      app->term.accent_dirty = 0;
    }
    if (app->term.need_present) {
      grid_copy(&app->term.display, &app->term.grid);
      app->term.need_present = 0;
      gtk_widget_queue_draw(app->area);
    }
    maybe_send_ready(app);
  }

  if (condition & (G_IO_HUP | G_IO_ERR | G_IO_NVAL)) {
    app->pty_watch = 0;
    return G_SOURCE_REMOVE;
  }
  return G_SOURCE_CONTINUE;
}

static gboolean force_kill_cb(gpointer data) {
  App *app = data;
  app->kill_timeout = 0;
  if (app->child_running && app->child_pid > 0) {
    kill(-app->child_pid, SIGKILL);
    kill(app->child_pid, SIGKILL);
  }
  return G_SOURCE_REMOVE;
}

static gboolean force_quit_cb(gpointer data) {
  App *app = data;
  app->quit_timeout = 0;
  if (app->window != NULL) {
    gtk_widget_destroy(app->window);
    app->window = NULL;
  }
  gtk_main_quit();
  return G_SOURCE_REMOVE;
}

static void request_shutdown(App *app) {
  if (app->closing) return;
  app->closing = 1;
  if (app->child_running && app->child_pid > 0) {
    kill(-app->child_pid, SIGHUP);
    kill(app->child_pid, SIGHUP);
    if (app->kill_timeout == 0) app->kill_timeout = g_timeout_add(350, force_kill_cb, app);
    if (app->quit_timeout == 0) app->quit_timeout = g_timeout_add(1500, force_quit_cb, app);
  }
  if (app->window != NULL) gtk_widget_hide(app->window);
}

static gboolean on_delete_event(GtkWidget *widget, GdkEvent *event, gpointer data) {
  App *app = data;
  (void)widget;
  (void)event;
  request_shutdown(app);
  return TRUE;
}

static void on_window_destroy(GtkWidget *widget, gpointer data) {
  App *app = data;
  (void)widget;
  app->window = NULL;
  gtk_main_quit();
}

static gboolean on_unix_signal(gpointer data) {
  App *app = data;
  request_shutdown(app);
  return G_SOURCE_CONTINUE;
}

static void on_child_exit(GPid pid, gint status, gpointer data) {
  App *app = data;
  (void)pid;
  app->child_watch = 0;
  app->child_running = 0;
  if (WIFEXITED(status)) {
    app->exit_code = WEXITSTATUS(status);
  } else if (WIFSIGNALED(status)) {
    app->exit_code = 128 + WTERMSIG(status);
  } else {
    app->exit_code = 1;
  }
  if (app->kill_timeout != 0) {
    g_source_remove(app->kill_timeout);
    app->kill_timeout = 0;
  }
  if (app->quit_timeout != 0) {
    g_source_remove(app->quit_timeout);
    app->quit_timeout = 0;
  }
  app->closing = 1;
  if (app->window != NULL) {
    GtkWidget *window = app->window;
    app->window = NULL;
    gtk_widget_destroy(window);
  }
  gtk_main_quit();
}

static gboolean on_area_map(GtkWidget *widget, GdkEvent *event, gpointer data) {
  App *app = data;
  (void)widget;
  (void)event;
  gtk_widget_grab_focus(app->area);
  return FALSE;
}

static void setup_metrics(App *app) {
  app->font_normal = pango_font_description_from_string("Monospace 11");
  app->font_bold = pango_font_description_copy(app->font_normal);
  pango_font_description_set_weight(app->font_bold, PANGO_WEIGHT_BOLD);
  app->font_art = pango_font_description_from_string("Monospace");
  pango_font_description_set_absolute_size(app->font_art, ART_FONT_SIZE_PX * PANGO_SCALE);
  app->layout = gtk_widget_create_pango_layout(app->area, NULL);
  pango_layout_set_single_paragraph_mode(app->layout, TRUE);

  int width = 0;
  int height = 0;
  int normal_width = 0;
  pango_layout_set_font_description(app->layout, app->font_normal);
  pango_layout_set_text(app->layout, "M", -1);
  pango_layout_get_pixel_size(app->layout, &width, &height);
  normal_width = width;
  pango_layout_set_font_description(app->layout, app->font_bold);
  pango_layout_get_pixel_size(app->layout, &width, &height);
  if (width > normal_width) normal_width = width;
  app->cell_w = normal_width > 4 ? normal_width : 8;

  pango_layout_set_font_description(app->layout, app->font_normal);
  pango_layout_set_text(app->layout, "Ag", -1);
  pango_layout_get_pixel_size(app->layout, &width, &height);
  if (height < 8) height = 14;
  int baseline = pango_layout_get_baseline(app->layout);
  app->cell_h = height + 2;
  app->baseline_offset = 1 + (baseline + PANGO_SCALE / 2) / PANGO_SCALE;

  /* Small dedicated glyph grid for the native artwork overlays. */
  pango_layout_set_font_description(app->layout, app->font_art);
  pango_layout_set_text(app->layout, "M", -1);
  pango_layout_get_pixel_size(app->layout, &width, &height);
  app->art_cell_w = width > 1 ? width : 4;
  app->art_cell_h = app->art_cell_w * 2;
  pango_layout_set_text(app->layout, "Ag", -1);
  pango_layout_get_pixel_size(app->layout, &width, &height);
  baseline = pango_layout_get_baseline(app->layout);
  app->art_baseline_offset = (baseline + PANGO_SCALE / 2) / PANGO_SCALE;
  if (app->art_baseline_offset > app->art_cell_h) app->art_baseline_offset = app->art_cell_h;
}

static void install_css(void) {
  static const char *css =
      "window, window.background { background-color: #000000; }\n"
      "headerbar.openlauncher-headerbar { background-image: none; background-color: #000000;"
      " border-bottom: 1px solid #1b1b1b; box-shadow: none; min-height: 46px;"
      " padding: 0 8px; color: #e6e6e6; }\n"
      "headerbar.openlauncher-headerbar .openlauncher-brand { color: #e6e6e6;"
      " font-weight: 600; font-size: 13px; letter-spacing: 0.2px; }\n"
      /* Use our own title-button class rather than GTK's titlebutton class so */
      /* desktop themes cannot swap in larger hover icons or animated transforms. */
      "headerbar.openlauncher-headerbar button.openlauncher-titlebutton {"
      " background-image: none; background-color: transparent; border: 1px solid transparent;"
      " box-shadow: none; text-shadow: none; -gtk-icon-shadow: none;"
      " -gtk-icon-transform: none; transition: none; color: #c8c8c8;"
      " min-width: 22px; min-height: 22px; padding: 0; border-radius: 5px;"
      " font-size: 14px; font-weight: 500; }\n"
      "headerbar.openlauncher-headerbar button.openlauncher-titlebutton:hover,"
      "headerbar.openlauncher-headerbar button.openlauncher-titlebutton:active,"
      "headerbar.openlauncher-headerbar button.openlauncher-titlebutton:focus,"
      "headerbar.openlauncher-headerbar button.openlauncher-titlebutton:backdrop,"
      "headerbar.openlauncher-headerbar button.openlauncher-titlebutton:checked {"
      " background-image: none; box-shadow: none; text-shadow: none;"
      " -gtk-icon-shadow: none; -gtk-icon-transform: none; transition: none; }\n"
      "headerbar.openlauncher-headerbar button.openlauncher-titlebutton:hover {"
      " background-color: #1f1f1f; border-color: #2c2c2c; color: #f2f2f2; }\n"
      "headerbar.openlauncher-headerbar button.openlauncher-titlebutton:active {"
      " background-color: #2c2c2c; }\n"
      "headerbar.openlauncher-headerbar button.openlauncher-titlebutton.close:hover {"
      " background-color: #3a1f24; border-color: #5a2d35; color: #ffd7df; }\n";
  GtkCssProvider *provider = gtk_css_provider_new();
  gtk_css_provider_load_from_data(provider, css, -1, NULL);
  gtk_style_context_add_provider_for_screen(gdk_screen_get_default(),
                                            GTK_STYLE_PROVIDER(provider),
                                            GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);
  g_object_unref(provider);
}

static void on_minimize_clicked(GtkButton *button, gpointer data) {
  App *app = data;
  (void)button;
  gtk_window_iconify(GTK_WINDOW(app->window));
}

static void on_maximize_clicked(GtkButton *button, gpointer data) {
  App *app = data;
  (void)button;
  if (gtk_window_is_maximized(GTK_WINDOW(app->window))) {
    gtk_window_unmaximize(GTK_WINDOW(app->window));
  } else {
    gtk_window_maximize(GTK_WINDOW(app->window));
  }
}

static void on_close_clicked(GtkButton *button, gpointer data) {
  App *app = data;
  (void)button;
  gtk_window_close(GTK_WINDOW(app->window));
}

static GtkWidget *make_title_button(App *app, const char *label, const char *name,
                                    GCallback callback) {
  GtkWidget *button = gtk_button_new_with_label(label);
  gtk_button_set_relief(GTK_BUTTON(button), GTK_RELIEF_NONE);
  gtk_widget_set_can_focus(button, FALSE);
  gtk_widget_set_focus_on_click(button, FALSE);
  gtk_widget_set_valign(button, GTK_ALIGN_CENTER);
  gtk_widget_set_tooltip_text(button, name);
  GtkStyleContext *style = gtk_widget_get_style_context(button);
  gtk_style_context_add_class(style, "openlauncher-titlebutton");
  if (strcmp(name, "Close") == 0) gtk_style_context_add_class(style, "close");
  g_signal_connect(button, "clicked", callback, app);
  return button;
}

static void create_window(App *app, const char *title) {
  install_css();

  app->window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
  gtk_window_set_title(GTK_WINDOW(app->window), title);
  gtk_window_set_role(GTK_WINDOW(app->window), "openlauncher");
  g_signal_connect(app->window, "delete-event", G_CALLBACK(on_delete_event), app);
  g_signal_connect(app->window, "destroy", G_CALLBACK(on_window_destroy), app);
  g_signal_connect(app->window, "key-press-event", G_CALLBACK(on_key_press), app);

  app->header = gtk_header_bar_new();
  gtk_header_bar_set_show_close_button(GTK_HEADER_BAR(app->header), FALSE);
  gtk_header_bar_set_decoration_layout(GTK_HEADER_BAR(app->header), "");
  gtk_style_context_add_class(gtk_widget_get_style_context(app->header),
                              "openlauncher-headerbar");

  app->brand = gtk_label_new(NULL);
  gtk_style_context_add_class(gtk_widget_get_style_context(app->brand), "openlauncher-brand");
  gtk_widget_set_margin_start(app->brand, 6);
  gtk_header_bar_pack_start(GTK_HEADER_BAR(app->header), app->brand);
  {
    uint8_t *accent = app->term.accent_rgb;
    char markup[128];
    snprintf(markup, sizeof(markup),
             "<span foreground=\"#%02x%02x%02x\">\xe2\x97\x86</span>  OpenLauncher",
             accent[0], accent[1], accent[2]);
    gtk_label_set_markup(GTK_LABEL(app->brand), markup);
  }

  GtkWidget *close_button = make_title_button(app, "\xc3\x97", "Close",
                                              G_CALLBACK(on_close_clicked));
  GtkWidget *max_button = make_title_button(app, "\xe2\x96\xa1", "Maximize",
                                            G_CALLBACK(on_maximize_clicked));
  GtkWidget *min_button = make_title_button(app, "\xe2\x80\x93", "Minimize",
                                            G_CALLBACK(on_minimize_clicked));
  gtk_header_bar_pack_end(GTK_HEADER_BAR(app->header), close_button);
  gtk_header_bar_pack_end(GTK_HEADER_BAR(app->header), max_button);
  gtk_header_bar_pack_end(GTK_HEADER_BAR(app->header), min_button);
  gtk_window_set_titlebar(GTK_WINDOW(app->window), app->header);

  app->area = gtk_drawing_area_new();
  gtk_widget_set_can_focus(app->area, TRUE);
  gtk_widget_add_events(app->area, GDK_BUTTON_PRESS_MASK | GDK_BUTTON_RELEASE_MASK |
                                       GDK_SCROLL_MASK | GDK_SMOOTH_SCROLL_MASK);
  g_signal_connect(app->area, "draw", G_CALLBACK(on_draw), app);
  g_signal_connect(app->area, "size-allocate", G_CALLBACK(on_area_size_allocate), app);
  g_signal_connect(app->area, "button-press-event", G_CALLBACK(on_button_press), app);
  g_signal_connect(app->area, "button-release-event", G_CALLBACK(on_button_release), app);
  g_signal_connect(app->area, "scroll-event", G_CALLBACK(on_scroll), app);
  g_signal_connect(app->area, "map-event", G_CALLBACK(on_area_map), app);
  gtk_container_add(GTK_CONTAINER(app->window), app->area);

  setup_metrics(app);
  gtk_window_set_default_size(GTK_WINDOW(app->window),
                              DEFAULT_COLS * app->cell_w + PAD_X * 2,
                              DEFAULT_ROWS * app->cell_h + PAD_Y * 2);
  GdkGeometry hints;
  memset(&hints, 0, sizeof(hints));
  hints.min_width = MIN_COLS * app->cell_w + PAD_X * 2;
  hints.min_height = MIN_ROWS * app->cell_h + PAD_Y * 2;
  gtk_window_set_geometry_hints(GTK_WINDOW(app->window), NULL, &hints, GDK_HINT_MIN_SIZE);
}

static int spawn_child(App *app, char **child_argv) {
  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_row = (unsigned short)app->term.rows;
  ws.ws_col = (unsigned short)app->term.cols;
  ws.ws_xpixel = (unsigned short)(app->term.cols * app->cell_w);
  ws.ws_ypixel = (unsigned short)(app->term.rows * app->cell_h);

  int master = -1;
  pid_t pid = forkpty(&master, NULL, NULL, &ws);
  if (pid < 0) {
    perror("openlauncher-window: forkpty");
    return -1;
  }
  if (pid == 0) {
    struct termios tio;
    if (tcgetattr(STDIN_FILENO, &tio) == 0) {
      cfmakeraw(&tio);
      tcsetattr(STDIN_FILENO, TCSANOW, &tio);
    }
    setenv("TERM", "xterm-256color", 1);
    execvp(child_argv[0], child_argv);
    dprintf(STDERR_FILENO, "openlauncher-window: cannot run %s: %s\r\n",
            child_argv[0], strerror(errno));
    _exit(127);
  }

  app->child_pid = pid;
  app->child_running = 1;
  app->master_fd = master;
  int flags = fcntl(master, F_GETFL, 0);
  if (flags >= 0) fcntl(master, F_SETFL, flags | O_NONBLOCK);

  app->pty_channel = g_io_channel_unix_new(master);
  g_io_channel_set_encoding(app->pty_channel, NULL, NULL);
  g_io_channel_set_buffered(app->pty_channel, FALSE);
  app->pty_watch = g_io_add_watch(app->pty_channel,
                                  G_IO_IN | G_IO_HUP | G_IO_ERR | G_IO_NVAL,
                                  on_pty_ready, app);
  app->child_watch = g_child_watch_add(pid, on_child_exit, app);
  return 0;
}

static int run_window(const char *title, char **child_argv) {
  App *app = g_new0(App, 1);
  app->master_fd = -1;

  terminal_init(&app->term, DEFAULT_COLS, DEFAULT_ROWS);
  {
    const char *accent_env = g_getenv("OPENLAUNCHER_ACCENT");
    if (accent_env != NULL) {
      terminal_set_accent_hex(&app->term, accent_env);
      app->term.accent_dirty = 0;
    }
  }
  create_window(app, title);
  if (spawn_child(app, child_argv) != 0) {
    gtk_widget_destroy(app->window);
    app->window = NULL;
    terminal_free(&app->term);
    if (app->layout) g_object_unref(app->layout);
    if (app->font_normal) pango_font_description_free(app->font_normal);
    if (app->font_bold) pango_font_description_free(app->font_bold);
    if (app->font_art) pango_font_description_free(app->font_art);
    for (int i = 0; i < ART_SLOTS; i++) {
      if (app->art_cache[i].surface != NULL) cairo_surface_destroy(app->art_cache[i].surface);
    }
    g_free(app);
    return 1;
  }

  g_unix_signal_add(SIGTERM, on_unix_signal, app);
  g_unix_signal_add(SIGINT, on_unix_signal, app);
  g_unix_signal_add(SIGHUP, on_unix_signal, app);

  gtk_widget_show_all(app->window);
  app->window_shown = 1;
  for (int i = 0; i < 32 && gtk_events_pending(); i++) gtk_main_iteration_do(FALSE);
  maybe_send_ready(app);

  gtk_main();

  int exit_code = app->exit_code;
  if (app->kill_timeout != 0) g_source_remove(app->kill_timeout);
  if (app->quit_timeout != 0) g_source_remove(app->quit_timeout);
  if (app->pty_watch != 0) g_source_remove(app->pty_watch);
  if (app->child_watch != 0) g_source_remove(app->child_watch);
  if (app->child_running && app->child_pid > 0) {
    kill(-app->child_pid, SIGKILL);
    kill(app->child_pid, SIGKILL);
    waitpid(app->child_pid, NULL, 0);
  }
  if (app->pty_channel != NULL) {
    g_io_channel_shutdown(app->pty_channel, FALSE, NULL);
    g_io_channel_unref(app->pty_channel);
    app->pty_channel = NULL;
    app->master_fd = -1;
  } else if (app->master_fd >= 0) {
    close(app->master_fd);
  }
  if (app->layout != NULL) g_object_unref(app->layout);
  if (app->font_normal != NULL) pango_font_description_free(app->font_normal);
  if (app->font_bold != NULL) pango_font_description_free(app->font_bold);
  if (app->font_art != NULL) pango_font_description_free(app->font_art);
  for (int i = 0; i < ART_SLOTS; i++) {
    if (app->art_cache[i].surface != NULL) cairo_surface_destroy(app->art_cache[i].surface);
  }
  terminal_free(&app->term);
  g_free(app);
  return exit_code;
}

/* ------------------------------------------------------------------------- */
/* Parser self-test (no display required)                                    */
/* ------------------------------------------------------------------------- */

#define SELFTEST_CHECK(cond, message)                                                \
  do {                                                                               \
    if (!(cond)) {                                                                   \
      fprintf(stderr, "openlauncher-window self-test failed: %s (line %d)\n",        \
              message, __LINE__);                                                    \
      return 1;                                                                      \
    }                                                                                \
  } while (0)

static int run_self_test(void) {
  Terminal term;
  terminal_init(&term, 20, 5);

  terminal_feed(&term, (const uint8_t *)"hello", strlen("hello"));
  SELFTEST_CHECK(grid_at(&term.grid, 0, 0)->cp == 'h', "plain text starts at origin");
  SELFTEST_CHECK(grid_at(&term.grid, 4, 0)->cp == 'o', "plain text advances");
  SELFTEST_CHECK(grid_at(&term.grid, 5, 0)->cp == 0, "no stray cell after text");
  SELFTEST_CHECK(color_equal(grid_at(&term.grid, 0, 0)->fg, color_default()), "default foreground");
  SELFTEST_CHECK(term.need_present == 1, "unframed output requests a present");

  terminal_feed(&term, (const uint8_t *)"\x1b[0m\x1b[38;5;218m\x1b[1mA\x1b[0mB", strlen("\x1b[0m\x1b[38;5;218m\x1b[1mA\x1b[0mB"));
  const Cell *a = grid_at(&term.grid, 5, 0);
  const Cell *b = grid_at(&term.grid, 6, 0);
  SELFTEST_CHECK(a->cp == 'A' && color_equal(a->fg, color_index(218)) && a->bold == 1, "SGR colour and bold");
  SELFTEST_CHECK(b->cp == 'B' && color_equal(b->fg, color_default()) && b->bold == 0, "SGR reset");

  /* Escape sequence split across two writes. */
  terminal_feed(&term, (const uint8_t *)"\x1b", strlen("\x1b"));
  terminal_feed(&term, (const uint8_t *)"[2;3HZ", strlen("[2;3HZ"));
  SELFTEST_CHECK(grid_at(&term.grid, 2, 1)->cp == 'Z', "CUP cursor positioning");

  /* Wide UTF-8 glyph split across writes. */
  terminal_feed(&term, (const uint8_t *)"\x1b[2J\x1b[H", strlen("\x1b[2J\x1b[H"));
  terminal_feed(&term, (const uint8_t *)"\xe7\x95", strlen("\xe7\x95"));
  terminal_feed(&term, (const uint8_t *)"\x8c", strlen("\x8c"));
  const Cell *wide = grid_at(&term.grid, 0, 0);
  SELFTEST_CHECK(wide->cp == 0x754c && wide->width == 2, "wide glyph decoding");
  SELFTEST_CHECK(grid_at(&term.grid, 1, 0)->cp == CONT_CP, "wide glyph continuation cell");
  SELFTEST_CHECK(term.cursor_x == 2, "wide glyph advances cursor by two");

  /* Synchronised frame marker and background colour. */
  terminal_feed(&term, (const uint8_t *)"\x1b[?2026h\x1b[H\x1b[48;5;16mxy", strlen("\x1b[?2026h\x1b[H\x1b[48;5;16mxy"));
  SELFTEST_CHECK(term.sync_active == 1, "sync frame begins");
  SELFTEST_CHECK(term.need_present == 0, "sync frame defers painting");
  terminal_feed(&term, (const uint8_t *)"\x1b[?2026l", strlen("\x1b[?2026l"));
  SELFTEST_CHECK(term.sync_active == 0 && term.need_present == 1, "sync frame presents");
  SELFTEST_CHECK(grid_at(&term.grid, 0, 0)->cp == 'x' &&
                     color_equal(grid_at(&term.grid, 0, 0)->bg, color_index(16)),
                 "background colour");
  SELFTEST_CHECK(grid_at(&term.grid, 1, 0)->cp == 'y', "frame content");

  /* 24-bit truecolour foreground and background. */
  terminal_feed(&term, (const uint8_t *)"\x1b[0m\x1b[38;2;255;140;66m\x1b[48;2;18;18;18mT", strlen("\x1b[0m\x1b[38;2;255;140;66m\x1b[48;2;18;18;18mT"));
  const Cell *tc = grid_at(&term.grid, 2, 0);
  SELFTEST_CHECK(tc->cp == 'T' && tc->fg.mode == 2 && tc->fg.r == 255 && tc->fg.g == 140 &&
                     tc->fg.b == 66,
                 "truecolour foreground");
  SELFTEST_CHECK(tc->bg.mode == 2 && tc->bg.r == 18 && tc->bg.g == 18 && tc->bg.b == 18,
                 "truecolour background");

  /* OSC accent updates the native header colour and flags a repaint. */
  terminal_feed(&term, (const uint8_t *)"\x1b]777;accent=#12ab34\x07", strlen("\x1b]777;accent=#12ab34\x07"));
  SELFTEST_CHECK(term.accent_dirty == 1 && term.accent_rgb[0] == 0x12 &&
                     term.accent_rgb[1] == 0xab && term.accent_rgb[2] == 0x34,
                 "OSC accent colour");
  term.accent_dirty = 0;

  /* OSC artwork overlays: binary grid decode, validation, and clearing. */
  {
    uint8_t grid_bytes[] = {
      0, 2, 0, 1, /* columns = 2, rows = 1 */
      255, 0, 0, 'A',
      0, 255, 0, 'B',
    };
    gchar *b64 = g_base64_encode(grid_bytes, sizeof(grid_bytes));
    gchar *seq = g_strdup_printf("\x1b]777;art=banner;3;4;20;6;%s\x07", b64);
    terminal_feed(&term, (const uint8_t *)seq, strlen(seq));
    g_free(seq);
    g_free(b64);
    SELFTEST_CHECK(term.art[0].active && term.art[0].columns == 2 && term.art[0].rows == 1,
                   "OSC art grid decode");
    SELFTEST_CHECK(term.art[0].col == 3 && term.art[0].row == 4 && term.art[0].width == 20 &&
                       term.art[0].height == 6,
                   "OSC art rect");
    SELFTEST_CHECK(term.art[0].cells != NULL && term.art[0].cells[0] == 255 &&
                       term.art[0].cells[2] == 0 && term.art[0].cells[3] == 'A',
                   "OSC art cell payload");
    SELFTEST_CHECK(term.art[0].cells[7] == 'B', "OSC art second cell");
    terminal_feed(&term, (const uint8_t *)"\x1b]777;art=clear;banner\x07",
                  strlen("\x1b]777;art=clear;banner\x07"));
    SELFTEST_CHECK(!term.art[0].active, "OSC art slot clear");

    /* Invalid payloads are ignored without disturbing existing art. */
    terminal_feed(&term, (const uint8_t *)"\x1b]777;art=poster;0;0;10;4;AAAA\x07",
                  strlen("\x1b]777;art=poster;0;0;10;4;AAAA\x07"));
    SELFTEST_CHECK(!term.art[1].active, "invalid OSC art payload ignored");

    /* Overlay payload split across two writes is buffered. */
    gchar *big = g_base64_encode(grid_bytes, sizeof(grid_bytes));
    gchar *seq2 = g_strdup_printf("\x1b]777;art=poster;1;2;8;3;%s\x1b\\", big);
    size_t seq2_len = strlen(seq2);
    size_t split = seq2_len / 2;
    terminal_feed(&term, (const uint8_t *)seq2, split);
    SELFTEST_CHECK(!term.art[1].active, "split OSC art waits for terminator");
    terminal_feed(&term, (const uint8_t *)seq2 + split, seq2_len - split);
    SELFTEST_CHECK(term.art[1].active && term.art[1].columns == 2, "split OSC art decoded");
    g_free(seq2);
    g_free(big);

    /* Leaving the alternate screen clears overlays. */
    terminal_feed(&term, (const uint8_t *)"\x1b[?1049h", strlen("\x1b[?1049h"));
    SELFTEST_CHECK(!term.art[0].active && !term.art[1].active, "alternate screen clears overlays");
  }

  /* Mouse reporting modes. */
  SELFTEST_CHECK(!term.mouse_1000 && !term.mouse_1006, "mouse modes start off");
  terminal_feed(&term, (const uint8_t *)"\x1b[?1000h\x1b[?1006h", strlen("\x1b[?1000h\x1b[?1006h"));
  SELFTEST_CHECK(term.mouse_1000 && term.mouse_1006, "mouse modes enabled");
  terminal_feed(&term, (const uint8_t *)"\x1b[?1006l\x1b[?1000l", strlen("\x1b[?1006l\x1b[?1000l"));
  SELFTEST_CHECK(!term.mouse_1000 && !term.mouse_1006, "mouse modes disabled");

  /* Reset foreground/background and clear screen. */
  terminal_feed(&term, (const uint8_t *)"\x1b[38;5;230m\x1b[48;5;233m\x1b[39m\x1b[49m", strlen("\x1b[38;5;230m\x1b[48;5;233m\x1b[39m\x1b[49m"));
  SELFTEST_CHECK(color_equal(term.fg, color_default()) && color_equal(term.bg, color_default()), "SGR defaults restored");
  terminal_feed(&term, (const uint8_t *)"\x1b[2J", strlen("\x1b[2J"));
  SELFTEST_CHECK(grid_at(&term.grid, 0, 0)->cp == 0, "erase display clears the grid");

  /* Resize keeps existing cells and clamps the cursor. */
  terminal_feed(&term, (const uint8_t *)"\x1b[Habc", strlen("\x1b[Habc"));
  terminal_resize(&term, 30, 6);
  SELFTEST_CHECK(term.cols == 30 && term.rows == 6, "resize dimensions");
  SELFTEST_CHECK(grid_at(&term.grid, 0, 0)->cp == 'a' && grid_at(&term.grid, 2, 0)->cp == 'c',
                 "resize preserves content");

  /* CRLF framing as emitted by the TUI. */
  terminal_feed(&term, (const uint8_t *)"\x1b[2J\x1b[Hrow\x1b[49m\r\r\n\x1b[48;5;16mnext", strlen("\x1b[2J\x1b[Hrow\x1b[49m\r\r\n\x1b[48;5;16mnext"));
  SELFTEST_CHECK(grid_at(&term.grid, 0, 0)->cp == 'r' && grid_at(&term.grid, 0, 1)->cp == 'n',
                 "CRLF moves to the next row");
  SELFTEST_CHECK(term.cursor_y == 1 && color_equal(grid_at(&term.grid, 0, 1)->bg, color_index(16)), "row background");

  terminal_free(&term);
  printf("openlauncher-window self-test: ok\n");
  return 0;
}

int main(int argc, char **argv) {
  const char *title = "OpenLauncher";
  const char *child_start = NULL;
  gboolean self_test = FALSE;

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--self-test") == 0) {
      self_test = TRUE;
    } else if (strcmp(argv[i], "--title") == 0 && i + 1 < argc) {
      title = argv[++i];
    } else if (strcmp(argv[i], "--") == 0) {
      if (i + 1 < argc) child_start = argv[i + 1];
      break;
    } else if (argv[i][0] == '-') {
      fprintf(stderr, "openlauncher-window: unknown option %s\n", argv[i]);
      return 2;
    } else {
      child_start = argv[i];
      break;
    }
  }

  if (self_test) return run_self_test();
  if (child_start == NULL) {
    fprintf(stderr, "usage: openlauncher-window [--title TITLE] -- PROGRAM [ARGS...]\n");
    return 2;
  }

  int first = 0;
  for (int i = 1; i < argc; i++) {
    if (argv[i] == child_start) {
      first = i;
      break;
    }
  }
  if (first == 0) return 2;

  char *title_copy = g_strdup(title);
  int count = argc - first;
  char **child_argv = g_new0(char *, (gsize)count + 1);
  for (int i = 0; i < count; i++) child_argv[i] = g_strdup(argv[first + i]);

  setlocale(LC_ALL, "");
  g_set_prgname("openlauncher");
  g_set_application_name("OpenLauncher");
  signal(SIGPIPE, SIG_IGN);

  /* Use core X11 input so wheel buttons reliably arrive as GDK_SCROLL_UP/DOWN
   * instead of zero-delta smooth events under some XWayland/XInput2 setups. */
  g_setenv("GDK_CORE_DEVICE_EVENTS", "1", FALSE);

  char *fake_argv[2] = {argv[0], NULL};
  char **fake_argv_p = fake_argv;
  int fake_argc = 1;
  if (!gtk_init_check(&fake_argc, &fake_argv_p)) {
    fprintf(stderr, "openlauncher-window: could not open a graphical display.\n");
    for (int i = 0; i < count; i++) g_free(child_argv[i]);
    g_free(child_argv);
    g_free(title_copy);
    return 2;
  }
  gdk_set_program_class("OpenLauncher");

  int result = run_window(title_copy, child_argv);

  for (int i = 0; i < count; i++) g_free(child_argv[i]);
  g_free(child_argv);
  g_free(title_copy);
  return result;
}
