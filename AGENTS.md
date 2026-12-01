# AGENTS.md — The Pakistan Edit

Broadcast video & editorial studio with 1:1 visual, framing, color, and loudness parity between a 120Hz React preview and server-side FFmpeg exports. Bilingual English / Urdu / Roman Urdu (`dir="auto"`, `unicode-bidi: plaintext`). Stack: Next.js 16 (App Router, Node.js), React 19, TypeScript (`noUncheckedIndexedAccess`), 5-layer CSS, FFmpeg + `ffprobe`.

## UI, CSS & Platform
- Preserve 5-layer pine (`#111c19`)/gold tokens, `dynamic-range-limit: constrained`, `round(nearest, ..., 1px)`, `.tpe-tabular-nums`, dark-only scheme, and 1:1 preview-to-FFmpeg card parity.
- Prefer native 2026/2027 primitives (`popover="auto"`, CSS Anchor Positioning, `<dialog>`, `inert`, `@starting-style`, `content-visibility`) over JS portals/listeners or third-party UI/state libraries.
- Never use `<input type="number">` (use `type="text" inputMode="decimal"`), `useTransition` on controlled inputs, or unrequested daemons.
- Keep `CarouselStudio` and `VideoStudio` bundle-isolated, and keep export engines (`JSZip`, `html-to-image`) lazily loaded on export click via `exportStatus.ts`.

## Non-Obvious Invariants (Never Regress)

### Playback, Scrubbing & Capture
- **120Hz `rAF` PLL (`useSmoothFramingLoop.ts`):** Never replace with `requestVideoFrameCallback` (`rVFC` clamps glides to 24/30fps).
- **Dual-Deck Sync (`useVideoElementSync.ts`):** Keep standby `!seeking` barrier, `safeSetMediaTime` + `keyframeTimes`, unmount decoder release (`pause`/`removeAttribute("src")`/`load`), and background-tab audio (no `visibilitychange` auto-pause).
- **Controls:** Keep pointer capture on scrubbers (`setPointerCapture`/`onLostPointerCapture`/`onPointerCancel`) and physical `e.code` hotkeys (`Space`, `KeyK`, `KeyC`) for Urdu layouts.
- **PNG Capture:** `pixelRatio: 2` for Carousel, `pixelRatio: 1` transparent overlays for FFmpeg; gate on `document.fonts.ready`, cache `getFontEmbedCSS()` per batch, `cacheBust: false`, `8000ms` timeout in `#export-capture-surface`.

### FFmpeg Export & Broadcast Audio
- **Video:** Software `libx264 -crf 14` BT.709 TV `yuv420p`, closed 2s GOP; conditional HDR→SDR (`zscale` + `tonemap=hable`) only on HLG/PQ. **Never** use hardware encoders (`nvenc`/`videotoolbox`).
- **Overlays & Geometry:** Lanczos straight-alpha overlays back to BT.709 TV; post-rotation dims, even (`2n` / `ceil(.../2)*2`) sizes, frame-quantized durations.
- **Audio:** Single-pass `alimiter` → `loudnorm` (`-14 LUFS / -1.5 dBTP`) → `48kHz 320k` AAC with `15ms` micro-fades. **Never** use two-pass `loudnorm`, Web Audio `MediaElementAudioSourceNode`, `-1.0 dBTP`, or global `highpass=f=80`.
- **Subtitles:** Escape ASS `\`, `{`, `}`, newlines; use `escapeFfmpegFilterPath` and bundled `tools/fonts`.

### Server & Security
- Export routes pin `runtime = "nodejs"`, `dynamic = "force-dynamic"`, `maxDuration = 300`, and write filtergraphs to cleaned-up `-filter_complex_script` files (Windows 32KB `CreateProcess` safety).
- Keep `spawn(..., { shell: false })` + `AbortSignal` (`SIGTERM` → `3s` `SIGKILL`), concurrency-1 export slot, `500MB` disk guard, 2h stale-file sweep, HTTP `206` ingest streaming, and existing `next.config.ts` security headers.

## Workflow
- Keep edits surgical and zero-bloat. Verify `npx tsc --noEmit`, `npx vitest run`, and `npm run build` after code changes.
