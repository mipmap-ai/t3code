// WebP animation frames can be partial rectangles blended over earlier frames.
// Use the libwebp compositor to measure the actual displayed pixels.
#include <stdio.h>
#include <stdlib.h>
#include <webp/demux.h>

int main(int argc, char **argv) {
  if (argc != 2) return 1;
  FILE *file = fopen(argv[1], "rb");
  if (!file || fseek(file, 0, SEEK_END)) return 1;
  long size = ftell(file);
  if (size <= 0) return 1;
  rewind(file);
  uint8_t *bytes = malloc(size);
  if (!bytes || fread(bytes, 1, size, file) != (size_t)size) return 1;
  fclose(file);

  WebPData data = {bytes, (size_t)size};
  WebPAnimDecoder *decoder = WebPAnimDecoderNew(&data, NULL);
  WebPAnimInfo info;
  if (!decoder || !WebPAnimDecoderGetInfo(decoder, &info)) return 1;
  const size_t pixels = (size_t)info.canvas_width * info.canvas_height;
  while (WebPAnimDecoderHasMoreFrames(decoder)) {
    uint8_t *rgba;
    int timestamp;
    if (!WebPAnimDecoderGetNext(decoder, &rgba, &timestamp) ||
        fwrite(rgba, 4, pixels, stdout) != pixels) return 1;
  }
  WebPAnimDecoderDelete(decoder);
  free(bytes);
  return fflush(stdout) != 0;
}
