// Halftone Filter (index.html). Everything runs in the browser; no libraries.
//
// 1. The image is scaled to a working copy (long side WORK px) and turned into gray levels.
// 2. The working copy is split into one region per dot: squares on the square grid,
//    hexagons (each pixel goes to its nearest dot) on the hexagonal grid.
// 3. Each region's darkness is averaged (integrated over the region, divided by its area).
// 4. That average is the share of the region the dot should cover; a lookup table turns
//    it into a radius, taking into account that big dots overlap their neighbors.
// Preview and download draw the same dots, only at a different scale.
(function () {
    "use strict";

    const WORK = 1000; // long side of the working image; dot sizes are measured in its pixels
    const SQRT3 = Math.sqrt(3);
    const PREVIEW_MAX = 2400; // cap on the preview canvas's pixel width

    const $ = (id) => document.getElementById(id);
    const canvas = $("ht-canvas");
    const sizeInput = $("ht-size");
    const brightnessInput = $("ht-brightness");
    const inkInput = $("ht-ink");
    const resolutionSelect = $("ht-resolution");
    const status = $("ht-status");

    // ---- coverage -> radius --------------------------------------------------------
    // For a dot spacing of 1, radiusFor[lattice][i] is the radius at which the dots
    // (with their overlaps) cover i/TABLE of the plane. Built by sampling one repeat of
    // the lattice: the share of samples closer than r to a dot center is the coverage
    // at radius r, so the sorted distances are the inverse.
    const TABLE = 1024;

    function radiusTable(lattice) {
        const height = lattice === "hex" ? SQRT3 : 1;
        // dot centers on the edges of one repeat (and its middle, for hex)
        const centers = lattice === "hex"
            ? [[0, 0], [1, 0], [0, SQRT3], [1, SQRT3], [0.5, SQRT3 / 2]]
            : [[0, 0], [1, 0], [0, 1], [1, 1]];
        const nx = 256;
        const ny = Math.round(nx * height);
        const dist = new Float32Array(nx * ny);
        let k = 0;
        for (let j = 0; j < ny; j++) {
            const y = ((j + 0.5) / ny) * height;
            for (let i = 0; i < nx; i++) {
                const x = (i + 0.5) / nx;
                let best = Infinity;
                for (const [cx, cy] of centers) {
                    const d = (x - cx) * (x - cx) + (y - cy) * (y - cy);
                    if (d < best) best = d;
                }
                dist[k++] = Math.sqrt(best);
            }
        }
        dist.sort();
        const table = new Float32Array(TABLE + 1);
        for (let i = 1; i <= TABLE; i++) {
            table[i] = dist[Math.min(dist.length - 1, Math.ceil((i / TABLE) * dist.length) - 1)];
        }
        return table;
    }

    const radiusFor = { square: radiusTable("square"), hex: radiusTable("hex") };

    // ---- state ---------------------------------------------------------------------
    let gray = null;      // Float32Array of darkness (0 white .. 1 black), gw x gh
    let gw = 0, gh = 0;   // working image size
    let cells = null;     // { x, y, tone, n } dot centers and average darkness
    let fileBase = "halftone";
    let imageVersion = 0; // goes up with every new image, so cached drawings know to redo

    function settings() {
        return {
            pitch: pitchFromSlider(Number(sizeInput.value)),
            lattice: document.querySelector('input[name="ht-lattice"]:checked').value,
            dot: pickedColor("ht-dot", "ht-dot-custom"),
            bg: pickedColor("ht-bg", "ht-bg-custom"),
            brightness: Number(brightnessInput.value),
            ink: Number(inkInput.value),
        };
    }

    // Dot spacing on a log scale: every step of the slider changes the spacing by the
    // same percentage, so fine screens (small spacing, the useful end for a filter)
    // get most of the travel and coarse ones a short stretch.
    const PITCH_MIN = 4;   // working pixels between dot centers: 250 dots across
    const PITCH_MAX = 60;  // about 17 dots across
    const SLIDER_MAX = Number(sizeInput.max);

    function pitchFromSlider(value) {
        return PITCH_MIN * Math.pow(PITCH_MAX / PITCH_MIN, value / SLIDER_MAX);
    }

    function pickedColor(name, customId) {
        const value = document.querySelector(`input[name="${name}"]:checked`).value;
        return value === "custom" ? $(customId).value : value;
    }

    // ---- 1. image -> gray levels ---------------------------------------------------
    // Throws if the browser won't let the page read the pixels (an image from another
    // site without permission); the current image is then kept.
    function loadSource(source, width, height) {
        const scale = WORK / Math.max(width, height);
        const w = Math.max(1, Math.round(width * scale));
        const h = Math.max(1, Math.round(height * scale));

        const work = document.createElement("canvas");
        work.width = w;
        work.height = h;
        const ctx = work.getContext("2d", { willReadFrequently: true });
        ctx.fillStyle = "#fff"; // transparent areas count as white paper
        ctx.fillRect(0, 0, w, h);
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(source, 0, 0, w, h);

        const px = ctx.getImageData(0, 0, w, h).data;
        const levels = new Float32Array(w * h);
        for (let i = 0, p = 0; i < levels.length; i++, p += 4) {
            // luma of the sRGB values (Rec. 709 weights)
            levels[i] = 1 - (0.2126 * px[p] + 0.7152 * px[p + 1] + 0.0722 * px[p + 2]) / 255;
        }
        gray = levels;
        gw = w;
        gh = h;
        cells = null;
        imageVersion++;
        updateResolutionLabels();
    }

    // ---- 2 + 3. regions and their average darkness ---------------------------------
    function buildCells(pitch, lattice) {
        const hex = lattice === "hex";
        const rowH = hex ? (pitch * SQRT3) / 2 : pitch;
        // enough rows and columns that every pixel lies between two of them,
        // with the grid centered on the image
        const rows = hex ? Math.ceil(gh / rowH) + 1 : Math.ceil(gh / pitch);
        const cols = hex ? Math.ceil(gw / pitch) + 1 : Math.ceil(gw / pitch);
        const oy = (gh - (rows - 1) * rowH) / 2;
        const ox = hex ? (gw - (cols - 0.5) * pitch) / 2 : (gw - (cols - 1) * pitch) / 2;
        const shift = (r) => (hex && r % 2 === 1 ? 0.5 : 0);

        const count = rows * cols;
        const sum = new Float64Array(count);
        const n = new Uint32Array(count);
        const clamp = (v, max) => (v < 0 ? 0 : v > max ? max : v);
        // nearest column in row r for a pixel at x
        const colIn = (r, x) => clamp(Math.round((x - ox) / pitch - shift(r)), cols - 1);

        for (let y = 0; y < gh; y++) {
            const py = y + 0.5;
            const r0 = clamp(Math.floor((py - oy) / rowH), rows - 1);
            const r1 = Math.min(r0 + 1, rows - 1);
            const row = hex ? null : clamp(Math.round((py - oy) / pitch), rows - 1);
            for (let x = 0; x < gw; x++) {
                const px = x + 0.5;
                let cell;
                if (!hex) {
                    cell = row * cols + colIn(row, px);
                } else {
                    // a hex region is the area nearer its dot than any other:
                    // the nearest dot is in one of the two rows around the pixel
                    const c0 = colIn(r0, px);
                    const c1 = colIn(r1, px);
                    const d0 = (px - (ox + (c0 + shift(r0)) * pitch)) ** 2 + (py - (oy + r0 * rowH)) ** 2;
                    const d1 = (px - (ox + (c1 + shift(r1)) * pitch)) ** 2 + (py - (oy + r1 * rowH)) ** 2;
                    cell = d0 <= d1 ? r0 * cols + c0 : r1 * cols + c1;
                }
                sum[cell] += gray[y * gw + x];
                n[cell]++;
            }
        }

        // keep only regions that touch the image
        let used = 0;
        for (let i = 0; i < count; i++) if (n[i]) used++;
        const out = { x: new Float32Array(used), y: new Float32Array(used), tone: new Float32Array(used), n: used };
        let k = 0;
        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
                const i = r * cols + c;
                if (!n[i]) continue;
                out.x[k] = ox + (c + shift(r)) * pitch;
                out.y[k] = oy + r * rowH;
                out.tone[k] = sum[i] / n[i];
                k++;
            }
        }
        return out;
    }

    let cellsKey = "";
    function currentCells(s) {
        const key = `${s.pitch}|${s.lattice}`;
        if (!cells || key !== cellsKey) {
            cells = buildCells(s.pitch, s.lattice);
            cellsKey = key;
        }
        return cells;
    }

    // ---- 4. drawing ----------------------------------------------------------------
    // Brightness bends the gray -> coverage curve: coverage = darkness ^ gamma.
    const gammaFor = (brightness) => Math.pow(2, brightness / 50);

    // The dots at output size: centers and radii in output pixels. scale = output pixels
    // per working pixel. Dots always grow with darkness, whatever their color: white
    // dots on black give a negative, like the OMG cover.
    function dotsAt(scale, s, from = currentCells(s), spacing = s.pitch) {
        const { x, y, tone, n } = from;
        const table = radiusFor[s.lattice];
        const pitch = spacing * scale;
        const gamma = gammaFor(s.brightness);
        const cx = new Float32Array(n), cy = new Float32Array(n), r = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            cx[i] = x[i] * scale;
            cy[i] = y[i] * scale;
            r[i] = table[Math.round(Math.pow(tone[i], gamma) * TABLE)] * pitch;
        }
        return { cx, cy, r, n };
    }

    // Draws the halftone on ctx. Ink 0: crisp vector dots. Ink above 0: printed look.
    function draw(ctx, scale, s) {
        const { width, height } = ctx.canvas;
        const dots = dotsAt(scale, s);
        if (s.ink) {
            const image = ctx.createImageData(width, height);
            inkify(image, dots, scale, s);
            ctx.putImageData(image, 0, 0);
            return;
        }
        ctx.fillStyle = s.bg;
        ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = s.dot;
        ctx.beginPath(); // one path for all dots: overlapping circles merge into one shape
        for (let i = 0; i < dots.n; i++) {
            const r = dots.r[i];
            if (r < 0.25) continue; // smaller than a quarter pixel: invisible anyway
            ctx.moveTo(dots.cx[i] + r, dots.cy[i]);
            ctx.arc(dots.cx[i], dots.cy[i], r, 0, Math.PI * 2);
        }
        ctx.fill();
    }

    // ---- ink spread ----------------------------------------------------------------
    // Every pixel gets its distance to the nearest dot edge (negative inside a dot), and
    // the ink is where that distance, shaken by noise, is below zero:
    // - neighboring dots are joined with a smooth minimum instead of a plain one, so
    //   where two dots nearly touch the ink runs into a bridge between them, while a dot
    //   on its own keeps exactly its size (the tones stay as they were);
    // - fine noise moves the edges in and out (paper fibers); being zero on average, it
    //   frays the dots without shrinking or growing them;
    // - coarse noise makes the ink a little heavier in some places than in others.
    // Sizes are fractions of the dot spacing and the noise lives in working-image
    // coordinates, so the preview and every download size show the same pattern.
    const INK_BRIDGE = 0.3;   // reach of the smooth minimum at full ink, in dot spacings
    const INK_FRAY = 0.07;    // edge shift from the fine noise at full ink, in dot spacings
    const INK_UNEVEN = 0.05;  // edge shift from the coarse noise at full ink, in dot spacings
    const NOISE_LAYERS = [    // period in dot spacings, edge shift scale
        { period: 0.35, amount: INK_FRAY * 0.65 },
        { period: 0.15, amount: INK_FRAY * 0.35 },
        { period: 4, amount: INK_UNEVEN },
    ];

    function inkify(image, dots, scale, s) {
        const { width: W, height: H, data } = image;
        const k = s.ink / 100;
        const pitchPx = s.pitch * scale;
        const bridge = INK_BRIDGE * k * pitchPx;
        // noise values run -0.5 .. 0.5, so each layer moves an edge by up to amount/2
        const amp = NOISE_LAYERS.map((l) => 2 * l.amount * k * pitchPx);
        const reach = amp.reduce((a, b) => a + b, 0) / 2 + 0.5; // beyond this, noise can't flip a pixel

        // 1. distance field: each dot writes its distance into the pixels around it.
        // Untouched pixels stay infinitely far, so they never pull a dot outward.
        const field = new Float32Array(W * H).fill(Infinity);
        const { cx, cy, r, n } = dots;
        for (let i = 0; i < n; i++) {
            if (r[i] < 0.25) continue;
            const m = r[i] + bridge + reach + 1;
            const x0 = Math.max(0, Math.floor(cx[i] - m)), x1 = Math.min(W - 1, Math.ceil(cx[i] + m));
            const y0 = Math.max(0, Math.floor(cy[i] - m)), y1 = Math.min(H - 1, Math.ceil(cy[i] + m));
            for (let py = y0; py <= y1; py++) {
                const dy = py + 0.5 - cy[i];
                let p = py * W + x0;
                for (let px = x0; px <= x1; px++, p++) {
                    const dx = px + 0.5 - cx[i];
                    const d = Math.sqrt(dx * dx + dy * dy) - r[i];
                    const a = field[p];
                    const lo = a < d ? a : d;
                    if (bridge > 0) {
                        // polynomial smooth minimum: dips below min(a, d) where both are close
                        const h = bridge - Math.abs(a - d);
                        field[p] = h > 0 ? lo - (h * h) / (4 * bridge) : lo;
                    } else {
                        field[p] = lo;
                    }
                }
            }
        }

        // 2. noise on the edges, one pixel of anti-aliasing, colors
        const layers = NOISE_LAYERS.map((l, j) => noiseLayer(l.period * s.pitch, scale, W, j + 7));
        const dot = rgbOf(s.dot), bg = rgbOf(s.bg);
        for (let y = 0; y < H; y++) {
            for (const l of layers) l.row(y);
            for (let x = 0, i = y * W; x < W; x++, i++) {
                let d = field[i];
                let a;
                if (d >= reach) a = 0;          // clearly paper: skip the noise
                else if (d <= -reach) a = 1;    // clearly ink
                else {
                    for (let j = 0; j < layers.length; j++) d += amp[j] * layers[j].at(x);
                    // Where the smooth minimum joined two dots the field is flatter than a
                    // true distance; dividing by its slope keeps the edge one pixel wide
                    // there too, instead of a soft smudge.
                    const gx = (x > 0 && x < W - 1) ? (field[i + 1] - field[i - 1]) / 2 : 1;
                    const gy = (y > 0 && y < H - 1) ? (field[i + W] - field[i - W]) / 2 : 0;
                    let slope = Math.sqrt(gx * gx + gy * gy);
                    slope = slope > 0.2 && slope < 1 ? slope : 1; // also catches Infinity/NaN next to untouched pixels
                    a = 0.5 - d / slope;
                    a = a < 0 ? 0 : a > 1 ? 1 : a;
                }
                const p = i * 4;
                data[p] = bg[0] + (dot[0] - bg[0]) * a;
                data[p + 1] = bg[1] + (dot[1] - bg[1]) * a;
                data[p + 2] = bg[2] + (dot[2] - bg[2]) * a;
                data[p + 3] = 255;
            }
        }
    }

    // Smooth value noise (-0.5 .. 0.5) with the given period in working pixels, sampled
    // at output pixels. row(y) prepares a row; at(x) reads it. Column lookups are
    // computed once per draw, so a sample costs a few multiplications.
    function noiseLayer(period, scale, W, salt) {
        const cols = Math.ceil(gw / period) + 2;
        const rows = Math.ceil(gh / period) + 2;
        const lattice = new Float32Array(cols * rows);
        for (let i = 0; i < lattice.length; i++) lattice[i] = rand(i, salt) - 0.5;
        const fade = (f) => f * f * (3 - 2 * f);
        const colIndex = new Int32Array(W);
        const colFade = new Float32Array(W);
        for (let x = 0; x < W; x++) {
            const u = (x + 0.5) / scale / period;
            colIndex[x] = Math.floor(u);
            colFade[x] = fade(u - Math.floor(u));
        }
        let top = 0, bottom = 0, rowFade = 0;
        return {
            row(y) {
                const v = (y + 0.5) / scale / period;
                const iy = Math.floor(v);
                top = iy * cols;
                bottom = top + cols;
                rowFade = fade(v - iy);
            },
            at(x) {
                const ix = colIndex[x], fx = colFade[x];
                const a = lattice[top + ix] + (lattice[top + ix + 1] - lattice[top + ix]) * fx;
                const b = lattice[bottom + ix] + (lattice[bottom + ix + 1] - lattice[bottom + ix]) * fx;
                return a + (b - a) * rowFade;
            },
        };
    }

    // 0..1, the same every time for the same index and salt
    function rand(i, salt) {
        let h = (Math.imul(i, 374761393) + Math.imul(salt, 668265263)) | 0;
        h = Math.imul(h ^ (h >>> 13), 1274126177);
        h ^= h >>> 16;
        return (h >>> 0) / 4294967296;
    }

    // [r, g, b] of any CSS color, via the canvas's own color parser
    function rgbOf(color) {
        const probe = document.createElement("canvas").getContext("2d");
        probe.fillStyle = color;
        const hex = probe.fillStyle; // opaque colors come back as #rrggbb
        return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    }

    // ---- preview -------------------------------------------------------------------
    let frame = 0;
    function schedule() {
        if (!frame) frame = requestAnimationFrame(renderPreview);
    }

    function renderPreview() {
        frame = 0;
        dropReady(); // a PNG rendered before this change no longer matches
        if (!gray) return;
        const s = settings();
        const cssWidth = canvas.parentElement.clientWidth || 600;
        const width = Math.min(PREVIEW_MAX, Math.round(cssWidth * (window.devicePixelRatio || 1)));
        const scale = width / gw;
        canvas.width = width;
        canvas.height = Math.max(1, Math.round(gh * scale));
        draw(canvas.getContext("2d"), scale, s);
        updateReadouts(s);
        renderPresetThumbs(s);
    }

    // ---- preset thumbnails ---------------------------------------------------------
    // Each preset shows the current image in its own two colors: a centered square crop
    // with a coarser grid than the preview, so the dots still read at thumbnail size.
    // Redrawn when the image, the grid or the brightness changes; dot size, the chosen
    // colors and ink don't affect them.
    const THUMB_DOTS = 26; // dots across a thumbnail
    let thumbKey = "";
    let thumbCells = null, thumbCellsKey = "";

    function renderPresetThumbs(s) {
        const key = `${imageVersion}|${s.lattice}|${s.brightness}`;
        if (key === thumbKey) return;
        thumbKey = key;

        const side = Math.min(gw, gh);            // the crop, in working pixels
        const spacing = side / THUMB_DOTS;
        const cellsKey = `${imageVersion}|${s.lattice}`;
        if (cellsKey !== thumbCellsKey) {
            thumbCells = buildCells(spacing, s.lattice);
            thumbCellsKey = cellsKey;
        }
        for (const preset of presets) {
            const thumb = preset.querySelector("canvas");
            const size = Math.max(32, Math.round((thumb.clientWidth || 58) * (window.devicePixelRatio || 1)));
            thumb.width = size;
            thumb.height = size;
            const scale = size / side;
            const ctx = thumb.getContext("2d");
            ctx.fillStyle = preset.dataset.bg;
            ctx.fillRect(0, 0, size, size);
            // shift so the middle of the image lands in the middle of the square
            ctx.translate(-((gw - side) / 2) * scale, -((gh - side) / 2) * scale);
            const dots = dotsAt(scale, s, thumbCells, spacing);
            ctx.fillStyle = preset.dataset.dot;
            ctx.beginPath();
            for (let i = 0; i < dots.n; i++) {
                const r = dots.r[i];
                if (r < 0.25) continue;
                ctx.moveTo(dots.cx[i] + r, dots.cy[i]);
                ctx.arc(dots.cx[i], dots.cy[i], r, 0, Math.PI * 2);
            }
            ctx.fill();
        }
    }

    function updateReadouts(s) {
        const across = `${Math.round(gw / s.pitch)} dots across`;
        $("ht-size-out").textContent = across;
        sizeInput.setAttribute("aria-valuetext", across); // screen readers say this, not 0..1000
        const b = s.brightness;
        $("ht-brightness-out").textContent = b > 0 ? `+${b}` : String(b);
        // curve: x = gray level (white at the left), y = dot size (bigger upward)
        const gamma = gammaFor(b);
        const points = [];
        for (let i = 0; i <= 20; i++) {
            const t = i / 20;
            points.push(`${(2 + t * 36).toFixed(1)},${(38 - Math.pow(t, gamma) * 36).toFixed(1)}`);
        }
        $("ht-curve-line").setAttribute("points", points.join(" "));
        $("ht-ink-out").textContent = s.ink ? String(s.ink) : "Off";
    }

    // ---- download ------------------------------------------------------------------
    function outputSize(longSide) {
        const scale = longSide / Math.max(gw, gh);
        return { scale, width: Math.round(gw * scale), height: Math.round(gh * scale) };
    }

    function updateResolutionLabels() {
        const names = { 1024: "Small", 2048: "Medium", 4096: "Large" };
        for (const option of resolutionSelect.options) {
            const { width, height } = outputSize(Number(option.value));
            option.textContent = `${names[option.value]} · ${width} × ${height} px`;
        }
    }

    // Phones and tablets get the share sheet: on iPhone its "Save Image" puts the PNG in
    // Photos, where a plain download would land in Files. Computers keep the download
    // (on Windows the share sheet would replace it with the system share dialog).
    const touch = window.matchMedia("(pointer: coarse)").matches;
    const downloadButton = $("ht-download");
    const downloadLabel = downloadButton.textContent;
    // The share sheet only opens right after a tap. If rendering took longer than that,
    // the file waits here and the button asks for one more tap.
    let ready = null;

    function dropReady() {
        if (!ready) return;
        ready = null;
        downloadButton.textContent = downloadLabel;
    }
    resolutionSelect.addEventListener("change", dropReady);

    downloadButton.addEventListener("click", function () {
        if (ready) {
            const file = ready;
            dropReady();
            share(file);
            return;
        }
        if (!gray || downloadButton.disabled) return;
        const { scale, width, height } = outputSize(Number(resolutionSelect.value));
        const before = status.textContent;
        // the ink look takes a moment at large sizes: say so, and let the message paint
        // before the work blocks the page
        downloadButton.disabled = true;
        status.textContent = "Rendering…";
        setTimeout(function () {
            const out = document.createElement("canvas");
            out.width = width;
            out.height = height;
            draw(out.getContext("2d", { willReadFrequently: true }), scale, settings());
            out.toBlob(function (blob) {
                downloadButton.disabled = false;
                status.textContent = before;
                save(blob);
            }, "image/png");
        }, 30);
    });

    function save(blob) {
        if (!blob) {
            status.textContent = "This browser couldn't make an image that large. Try a smaller resolution.";
            return;
        }
        const name = `${fileBase}-halftone.png`;
        const file = new File([blob], name, { type: "image/png" });
        if (touch && navigator.canShare && navigator.canShare({ files: [file] })) {
            share(file);
            return;
        }
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    function share(file) {
        navigator.share({ files: [file] }).catch(function (error) {
            // too long since the tap: keep the file for the next one.
            // (AbortError means the sheet was closed: nothing to do.)
            if (error.name === "NotAllowedError") {
                ready = file;
                downloadButton.textContent = "Save image";
            }
        });
    }

    // ---- upload --------------------------------------------------------------------
    // Three ways in: the file picker (or a dropped file), a pasted image, a pasted link.
    const urlInput = $("ht-url");
    const LINK_BLOCKED = "Couldn't use that link: it may not point to an image, or its site doesn't let other pages read its images. Save the image and upload it instead.";

    // src: an object URL (files) or a web link; label: shown under the drop zone
    function loadImage(src, label, base, onEnd) {
        const img = new Image();
        // ask another site for permission (CORS) up front; without it the page
        // could show the image but not read its pixels
        if (/^https?:/i.test(src)) img.crossOrigin = "anonymous";
        status.textContent = "Loading…";
        img.onload = function () {
            try {
                loadSource(img, img.naturalWidth, img.naturalHeight);
            } catch (e) {
                status.textContent = LINK_BLOCKED;
                onEnd();
                return;
            }
            onEnd();
            fileBase = base || "halftone";
            $("ht-file-name").textContent = label;
            status.textContent = `${img.naturalWidth} × ${img.naturalHeight} px`;
            schedule();
        };
        img.onerror = function () {
            onEnd();
            status.textContent = /^https?:/i.test(src) ? LINK_BLOCKED : "This browser can't open that image.";
        };
        img.src = src;
    }

    function openFile(file) {
        if (!file || !file.type.startsWith("image/")) {
            status.textContent = "That file isn't an image.";
            return;
        }
        const url = URL.createObjectURL(file);
        loadImage(url, file.name, file.name.replace(/\.[^.]+$/, ""), () => URL.revokeObjectURL(url));
    }

    function openLink(text) {
        let url;
        try {
            url = new URL(text);
        } catch (e) {
            status.textContent = "That doesn't look like a link.";
            return;
        }
        if (url.protocol === "data:") {
            loadImage(url.href, "Pasted image", "pasted", () => {});
            return;
        }
        if (url.protocol !== "https:" && url.protocol !== "http:") {
            status.textContent = "That doesn't look like a link.";
            return;
        }
        // file name for the download: last part of the path, without its extension
        let path = url.pathname;
        try { path = decodeURIComponent(path); } catch (e) { /* keep it encoded */ }
        const name = (path.split("/").pop() || "").replace(/\.[^.]+$/, "");
        loadImage(url.href, url.hostname + path, name, () => {});
    }

    $("ht-file").addEventListener("change", (event) => openFile(event.target.files[0]));

    $("ht-url-form").addEventListener("submit", function (event) {
        event.preventDefault();
        if (urlInput.value.trim()) openLink(urlInput.value.trim());
    });

    // Paste anywhere on the page: an image (copied with "Copy image") or a link to one.
    // In other text fields a paste stays a normal paste.
    document.addEventListener("paste", function (event) {
        const data = event.clipboardData;
        if (!data) return;
        const file = Array.from(data.files).find((f) => f.type.startsWith("image/"));
        if (file) {
            event.preventDefault();
            openFile(file);
            return;
        }
        const target = event.target instanceof Element ? event.target : null;
        if (target && target !== urlInput && target.closest("input, textarea, select, [contenteditable]")) return;
        const text = data.getData("text").trim();
        if (!/^(https?:\/\/|data:image\/)/i.test(text)) return;
        event.preventDefault();
        urlInput.value = text;
        openLink(text);
    });

    const drop = $("ht-drop");
    drop.addEventListener("dragover", function (event) {
        event.preventDefault();
        drop.classList.add("is-dragging");
    });
    drop.addEventListener("dragleave", () => drop.classList.remove("is-dragging"));
    drop.addEventListener("drop", function (event) {
        event.preventDefault();
        drop.classList.remove("is-dragging");
        openFile(event.dataTransfer.files[0]);
    });

    // ---- controls ------------------------------------------------------------------
    // A preset is a dot color + background pair from the swatches; it shows as chosen
    // while both swatches match it, whichever way they were picked.
    const presets = document.querySelectorAll(".ht-preset");

    function checkedValue(name) {
        return document.querySelector(`input[name="${name}"]:checked`).value;
    }

    function syncPresets() {
        const dot = checkedValue("ht-dot");
        const bg = checkedValue("ht-bg");
        for (const preset of presets) {
            preset.setAttribute("aria-pressed", String(preset.dataset.dot === dot && preset.dataset.bg === bg));
        }
    }

    for (const preset of presets) {
        preset.addEventListener("click", function () {
            document.querySelector(`input[name="ht-dot"][value="${preset.dataset.dot}"]`).checked = true;
            document.querySelector(`input[name="ht-bg"][value="${preset.dataset.bg}"]`).checked = true;
            syncPresets();
            schedule();
        });
    }

    document.querySelector(".ht-controls").addEventListener("input", function (event) {
        // picking a custom color selects its swatch
        if (event.target.type === "color") {
            event.target.previousElementSibling.checked = true;
        }
        syncPresets();
        schedule();
    });
    syncPresets();
    new ResizeObserver(schedule).observe(canvas.parentElement);

    // ---- sample image, until one is chosen -----------------------------------------
    function sample() {
        const c = document.createElement("canvas");
        c.width = 1200;
        c.height = 900;
        const ctx = c.getContext("2d");
        const sky = ctx.createLinearGradient(0, 0, 0, 900);
        sky.addColorStop(0, "#fff");
        sky.addColorStop(1, "#444");
        ctx.fillStyle = sky;
        ctx.fillRect(0, 0, 1200, 900);
        const ball = ctx.createRadialGradient(500, 330, 20, 600, 450, 330);
        ball.addColorStop(0, "#fff");
        ball.addColorStop(1, "#000");
        ctx.fillStyle = ball;
        ctx.beginPath();
        ctx.arc(600, 450, 300, 0, Math.PI * 2);
        ctx.fill();
        return c;
    }

    loadSource(sample(), 1200, 900);
    schedule();
})();
