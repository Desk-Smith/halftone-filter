# Halftone Filter

Turn a picture into a dot screen, right in your browser.

**Try it:** https://desk-smith.github.io/halftone-filter/

- Upload, drag and drop, or paste an image, or paste a link to one
- Dot size, square or hexagonal grid
- Presets after the NewJeans album covers, or your own dot and background colors
- Brightness curve and an ink setting for a printed look
- PNG download at 1024, 2048 or 4096 px, matching the preview

Your image never leaves your device: everything runs in the page, with no server and
no libraries.

## How it works

1. The image is scaled to a working copy (1000 px on the long side) and turned into
   gray levels.
2. The copy is split into one region per dot: squares on the square grid, hexagons on
   the hexagonal one (each pixel belongs to its nearest dot).
3. Each region's darkness is averaged. That is the share of the region the dot should
   cover; a lookup table turns it into a radius, allowing for big dots overlapping
   their neighbors, so a solid black area comes out solid.
4. Brightness bends that mapping (coverage = darkness ^ gamma).

**Ink.** With ink above zero the dots are drawn per pixel from a distance field: each
pixel stores its distance to the nearest dot edge. Neighboring dots are joined with a
smooth minimum, so ink runs into bridges where dots nearly touch, while a dot on its
own keeps its exact size. Zero-mean noise then shifts the edges in and out (frayed
edges, slightly uneven ink) without making the picture lighter or darker. Sizes and
noise scale with the dot spacing, so every download size shows the same pattern.

**Links.** An image from a link can only be read if its site allows other pages to
use its images (CORS). If it doesn't, save the image and upload it.

## Run it locally

No build step. Open `index.html` in a browser, or serve the folder:

```sh
python -m http.server
```

## Credits

Preset colors are taken from NewJeans album covers. This project is not affiliated with
NewJeans or ADOR; the album names only say where each palette comes from.

Fonts: Inter, Gelasio and Libre Baskerville, under the SIL Open Font License
(`fonts/OFL.txt`).

## License

MIT, see [LICENSE](LICENSE).
