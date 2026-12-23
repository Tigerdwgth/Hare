# xterm.js image addon, patched

`addon-image.mjs` is `@xterm/addon-image` 0.10.0-beta.335 with `orca.patch`, built by `build.mjs`. It draws the images
Codex sends with the Kitty graphics protocol.

The published build frees an image's pixels whenever its placement is deleted. Codex moves an image by deleting the
placement and placing the same image again, so scrolling made images disappear. The patch keeps the pixels.
It comes from [Orca](https://github.com/stablyai/orca) (MIT, commit 406348a404cc, `config/patches/xterm-src/`).

To rebuild after changing the version or the patch, run `npm ci` in `packages/server/frontend`, then
`node vendor/xterm-addon-image/build.mjs`. Drop this directory once a published `@xterm/addon-image` keeps the pixels.
