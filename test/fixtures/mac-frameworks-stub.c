// Stand-ins for the parts of CoreGraphics, CoreFoundation, ImageIO and ApplicationServices the
// connector calls, with Apple's C signatures, so the connector's ctypes bindings run off a Mac.
// Each records what it was given; the test reads that back with stub_* functions.
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct { double x, y; } CGPoint;
typedef struct { double width, height; } CGSize;
typedef struct { CGPoint origin; CGSize size; } CGRect;

static int fake;
static void *P = &fake;
const void *kCGImageDestinationLossyCompressionQuality = (void *)0x51;
const void *kCFBooleanTrue = (void *)0x52;
const void *kAXTrustedCheckOptionPrompt = (void *)0x53;
const char kCFTypeDictionaryKeyCallBacks[40], kCFTypeDictionaryValueCallBacks[40];

static double bounds[4] = {0, 0, 1440, 900};
static int screen_ok = 1, input_ok = 1, asked_screen, asked_input;
static double drawn[4];
static unsigned char *bitmap;
static size_t bitmap_w, bitmap_h, bitmap_bpr;
static uint32_t bitmap_info;
static size_t image_w, image_h, image_bpr;
static unsigned char image_first[4], image_last[4];
static double quality;
static const void *dict_key, *dict_value;
static int posted, last_type, last_button, last_down, last_code, last_units, scroll_units, scroll_count;
static double last_x, last_y;
static int64_t last_clicks;
static uint64_t last_flags;
static uint16_t last_text[8];
static int32_t scroll_v, scroll_h;
static int releases;

void stub_set(double x, double y, double w, double h, int s, int i) { bounds[0] = x; bounds[1] = y; bounds[2] = w; bounds[3] = h; screen_ok = s; input_ok = i; }
double stub_drawn(int i) { return drawn[i]; }
uint32_t stub_bitmap_info(void) { return bitmap_info; }
size_t stub_bitmap(int i) { return i == 0 ? bitmap_w : i == 1 ? bitmap_h : bitmap_bpr; }
size_t stub_image(int i) { return i == 0 ? image_w : i == 1 ? image_h : image_bpr; }
int stub_image_px(int last, int i) { return last ? image_last[i] : image_first[i]; }
double stub_quality(void) { return quality; }
int stub_dict_ok(void) { return dict_key == kCGImageDestinationLossyCompressionQuality || dict_key == kAXTrustedCheckOptionPrompt; }
const void *stub_dict_value(void) { return dict_value; }
int stub_posted(void) { return posted; }
int stub_last(int i) { return i == 0 ? last_type : i == 1 ? last_button : i == 2 ? last_down : i == 3 ? last_code : i == 4 ? last_units : i == 5 ? scroll_units : scroll_count; }
double stub_xy(int i) { return i ? last_y : last_x; }
int64_t stub_clicks(void) { return last_clicks; }
uint64_t stub_flags(void) { return last_flags; }
int stub_text(int i) { return last_text[i]; }
int stub_scroll(int i) { return i ? scroll_h : scroll_v; }
int stub_asked(int i) { return i ? asked_input : asked_screen; }
int stub_releases(void) { return releases; }

uint32_t CGMainDisplayID(void) { return 1; }
CGRect CGDisplayBounds(uint32_t d) { CGRect r = {{bounds[0], bounds[1]}, {bounds[2], bounds[3]}}; return r; }
void *CGDisplayCreateImage(uint32_t d) { return P; }
size_t CGImageGetWidth(void *i) { return 2880; }
void CGImageRelease(void *i) { releases++; }
void *CGColorSpaceCreateDeviceRGB(void) { return P; }
void CGColorSpaceRelease(void *s) {}
void *CGBitmapContextCreate(void *data, size_t w, size_t h, size_t bpc, size_t bpr, void *space, uint32_t info) {
	bitmap = data; bitmap_w = w; bitmap_h = h; bitmap_bpr = bpr; bitmap_info = info; return data;
}
void CGContextRelease(void *c) {}
void CGContextSetInterpolationQuality(void *c, int q) {}
void CGContextDrawImage(void *c, CGRect r, void *img) {
	drawn[0] = r.origin.x; drawn[1] = r.origin.y; drawn[2] = r.size.width; drawn[3] = r.size.height;
	// Pixel (x, y) gets BGRx bytes (x, y, 7, 0), so the test can see which part a JPEG was made of.
	for (size_t y = 0; y < bitmap_h; y++) for (size_t x = 0; x < bitmap_w; x++) {
		unsigned char *p = bitmap + y * bitmap_bpr + x * 4; p[0] = x & 255; p[1] = y & 255; p[2] = 7; p[3] = 0;
	}
}
static const unsigned char *provided;
static size_t provided_size;
void *CGDataProviderCreateWithData(void *info, const void *data, size_t size, void *release) { provided = data; provided_size = size; return P; }
void CGDataProviderRelease(void *p) {}
void *CGImageCreate(size_t w, size_t h, size_t bpc, size_t bpp, size_t bpr, void *space, uint32_t info, void *provider, const void *decode, bool interp, int intent) {
	image_w = w; image_h = h; image_bpr = bpr;
	memcpy(image_first, provided, 4);
	memcpy(image_last, provided + provided_size - 4, 4);
	return P;
}
void *CGEventCreateMouseEvent(void *src, uint32_t type, CGPoint at, uint32_t button) { last_type = type; last_x = at.x; last_y = at.y; last_button = button; last_clicks = 0; return P; }
void *CGEventCreateKeyboardEvent(void *src, uint16_t code, bool down) { last_code = code; last_down = down; last_units = 0; return P; }
void CGEventKeyboardSetUnicodeString(void *ev, unsigned long n, const uint16_t *s) { last_units = (int)n; memcpy(last_text, s, n * 2 < 16 ? n * 2 : 16); }
void CGEventSetFlags(void *ev, uint64_t f) { last_flags = f; }
void CGEventSetIntegerValueField(void *ev, uint32_t field, int64_t v) { if (field == 1) last_clicks = v; }
void CGEventPost(uint32_t tap, void *ev) { posted++; }
void *CGEventCreateScrollWheelEvent2(void *src, uint32_t units, uint32_t count, int32_t v, int32_t h, int32_t z) { scroll_units = units; scroll_count = count; scroll_v = v; scroll_h = h; return P; }
void CFRelease(const void *x) {}
static const unsigned char JPEG[] = {0xFF, 0xD8, 'f', 'a', 'k', 'e', 0xFF, 0xD9};
void *CFDataCreateMutable(void *a, long cap) { return P; }
long CFDataGetLength(void *d) { return sizeof JPEG; }
const unsigned char *CFDataGetBytePtr(void *d) { return JPEG; }
void *CFStringCreateWithCString(void *a, const char *s, uint32_t enc) { return strcmp(s, "public.jpeg") == 0 && enc == 0x08000100 ? P : NULL; }
void *CFNumberCreate(void *a, long type, const void *v) { if (type == 6) quality = *(const double *)v; return P; }
void *CFDictionaryCreate(void *a, const void **keys, const void **values, long n, const void *kc, const void *vc) {
	if (n != 1 || kc != kCFTypeDictionaryKeyCallBacks || vc != kCFTypeDictionaryValueCallBacks) return NULL;
	dict_key = keys[0]; dict_value = values[0]; return P;
}
void *CGImageDestinationCreateWithData(void *data, void *type, size_t count, void *opts) { return type == P && count == 1 ? P : NULL; }
void CGImageDestinationAddImage(void *dest, void *img, void *props) {}
bool CGImageDestinationFinalize(void *dest) { return true; }
unsigned char AXIsProcessTrusted(void) { return input_ok; }
unsigned char AXIsProcessTrustedWithOptions(void *opts) { asked_input++; return input_ok; }
bool CGPreflightScreenCaptureAccess(void) { return screen_ok; }
bool CGRequestScreenCaptureAccess(void) { asked_screen++; return screen_ok; }

// libobjc's autorelease pool: pushes and pops must pair.
static int pools;
int stub_pools(void) { return pools; }
static int pool_token;
void *objc_autoreleasePoolPush(void) { pools++; return &pool_token; }
void objc_autoreleasePoolPop(void *t) { if (t == &pool_token) pools--; }

// Carbon's keyboard layout: a French AZERTY layout (its letters on other keys than US), or none.
const void *kTISPropertyUnicodeKeyLayoutData = (void *)0x61;
static int layout_mods;
int stub_layout_mods(void) { return layout_mods; }
static int layout_kind = 1; // 1 AZERTY, 0 no layout data
void stub_layout(int k) { layout_kind = k; }
static char layout_bytes[16] = "layout";
void *TISCopyCurrentKeyboardLayoutInputSource(void) { return P; }
void *TISGetInputSourceProperty(void *src, const void *key) { return key == kTISPropertyUnicodeKeyLayoutData && layout_kind ? P : NULL; }
uint8_t LMGetKbdType(void) { return 40; }
int32_t UCKeyTranslate(const void *layout, uint16_t code, uint16_t action, uint32_t mods, uint32_t kbd, uint32_t opts, uint32_t *dead, unsigned long max, unsigned long *n, uint16_t *out) {
	// US letters by key code, with AZERTY's swaps: A<->Q, Z<->W, M on the ; key.
	static const char us[] = "asdfhgzxcv\0bqweryt123465=97-80]ou\0ip\0lj'k;\\,/nm.\0\0`";
	if (action != 3 || mods > 2 || kbd != 40 || opts != 1 || *dead != 0 || max != 4) return -1;
	layout_mods |= 1 << mods;
	char c = code < sizeof us - 1 ? us[code] : 0;
	// AZERTY's digit row: symbols unshifted (and with Command), digits with Shift.
	if (c >= '0' && c <= '9' && mods != 2) c = "\xe0&e\"'(-e_c"[c - '0'];
	if (c == 'a') c = 'q'; else if (c == 'q') c = 'a'; else if (c == 'z') c = 'w'; else if (c == 'w') c = 'z'; else if (c == ';') c = 'm'; else if (c == 'm') c = ',';
	if (!c) { *n = 0; return 0; }
	out[0] = (uint16_t)c; *n = 1; return 0;
}
