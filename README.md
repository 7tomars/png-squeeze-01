# png-squeeze

A lossless PNG re-compressor built for make.fun's "Squeeze screenshots into the
smallest PNG, 27 November 2026" bounty. One program, `main.ts` (Node 22, builtins
only), reads every screenshot of a set from `/input/<id>/image.png` (1280x720 RGBA,
stored uncompressed) and writes the same image back to `/output/<id>/image.png` in
as few bytes as it can — every pixel, including the colour of fully transparent
pixels, decodes back exactly.

## How it works

For each screenshot the program:

1. **Decodes** the stored input PNG to raw RGBA pixels with its own decoder.
2. **Analyses** the image: how many distinct colours it holds, whether every pixel
   is opaque, whether every pixel is grey, and whether its transparency is a single
   fully-transparent value that could ride in a `tRNS` chunk instead of an alpha
   channel.
3. **Builds every lossless form** that can hold the image: a palette (colour type
   3, transparent entries first so `tRNS` stays short; entries ordered by count, by
   luminance, or by first occurrence) when it has at most 256 colours; grey (0) or
   grey+alpha (4) when it is grey; RGB (2) or RGBA (6) otherwise, with a `tRNS` key
   when one transparent value covers all transparency.
4. **Filters** each form's rows several ways (each of the five PNG filters fixed, a
   minimum-signed-sum choice per row, a fewest-distinct-byte-pairs choice per row)
   and screens the candidates with zlib; the winner is finished with the strongest
   deflate stream available for its filtered data.
5. **Writes** a minimal PNG: only `IHDR`, `PLTE`, `tRNS`, `IDAT` and `IEND`
   chunks, one zlib stream, bit depth 8, no interlace.

Everything is a deterministic function of the pixels: no clock, no randomness, no
environment is read as a source of variation, and every search budget counts work
done rather than time, so two runs on the same set write byte-identical files.

## Running it

```
MAKEFUN_INPUT_DIR=<dir with i001..i008/image.png> \
MAKEFUN_OUTPUT_DIR=<dir to write answers into> \
node main.ts
```

Without the environment variables it reads `/input` and writes `/output`, as the
contest sandbox mounts them. Node 22.18 or later (it runs the TypeScript as it
is); nothing to install.
