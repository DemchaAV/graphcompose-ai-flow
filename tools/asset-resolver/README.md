# asset-resolver

Resolves the design assets that a GraphCompose template needs — icons from
[iconify.design](https://icon-sets.iconify.design/) and fonts from
[Google Fonts](https://fonts.google.com/) — and writes them into the
revision folder so the Template Coder agent can wire them into the
generated Java template.

The resolver is the only step that talks to the outside world. Every
artifact it produces lives inside the revision folder, which keeps each
revision self-contained and rollback-safe.

## SVG first, PNG as a fallback

GraphCompose draws vector icons directly: `SvgIcon.read(Path)` builds an icon
and `addSvgIcon(icon, width)` places it. So the resolver keeps the SVG Iconify
returns and only rasterises when this GraphCompose line genuinely cannot draw
it — the check is in `src/svg-compat.mjs` and encodes the reader's documented
subset, not a guess:

| refused, so the icon is rasterised | tolerated, so the icon stays vector |
|---|---|
| no `<svg>` root, or a DOCTYPE | `text` / `image` / `use` dropped, if other geometry survives |
| no viewBox and no plain width/height | an unresolved `clip-path`, which the reader ignores |
| a path command outside `M L H V C S Q T A Z` | a focal radial gradient, which is approximated |
| path data not starting with a moveto | `stop-opacity`, which is ignored |
| `skewX` / `skewY` | |
| relative units (`em`, `%`, viewport) in a length | |
| `spreadMethod` other than `pad` | |
| a paint referencing an id nothing defines | |
| nothing drawable left at all | |

The manifest records `format` and, when it is `png`, the `fallbackReason` in the
words of the check — so a raster in a bundle is explainable a year later rather
than looking like a decision nobody made.

ImageMagick is still required for that fallback, and the visual tooling uses it
independently; nothing here removes the dependency.

## Inputs and outputs

```text
<revision>/asset-request.json     ← written by the asset analysis in create phase 2
<revision>/assets/icons/*.svg     ← written by asset-resolver (vector, the normal case)
<revision>/assets/icons/*.png     ← only where GraphCompose cannot draw the SVG
<revision>/assets/fonts/*.ttf     ← written by asset-resolver (when downloads land)
<revision>/assets/images/*        ← staged or verified when asset-request.json declares images[]
<revision>/assets-manifest.json   ← written atomically after AJV validation, read by Template Coder
```

The `assets-manifest.json` shape is pinned by
[`schemas/assets-manifest.schema.json`](../../schemas/assets-manifest.schema.json)
(JSON Schema 2020-12). Before committing `assets-manifest.json`,
[`src/manifest-writer.mjs`](src/manifest-writer.mjs) stages the formatted JSON
to a unique sibling temporary file, parses and validates it through
`tools/schema-validate` (AJV), and atomically renames it into place with
Windows `EPERM`/`EACCES`/`EBUSY`/`ENOTEMPTY` retry backoff. Validation is
fail-closed: if `tools/schema-validate` is not installed (`npm run setup`) or
validation fails, the temporary file is removed and any existing
`assets-manifest.json` is left untouched. The schema is also enforced in CI by
the `schema-validation` job — any drift between what asset-resolver writes and
what Template Coder reads fails the build.

`asset-request.json` schema:

```json
{
  "icons": [
    {
      "token": "phone",
      "query": "phone outline",
      "preferredSets": ["mdi", "tabler", "lucide"],
      "size": 64,
      "pointSize": 9,
      "color": "#181818"
    },
    {
      "token": "expertise-badge",
      "iconSet": "mdi:check-circle-outline",
      "size": 96,
      "pointSize": 38,
      "color": "#181818"
    }
  ],
  "fonts": [
    { "role": "heading", "family": "Poppins", "weights": [400, 700],
      "source": "graphcompose-bundled" },
    { "role": "body",    "family": "Helvetica",
      "source": "standard14" }
  ]
}
```

`size` controls the rasterized PNG height in pixels **when the fallback fires**, and is null for an SVG; `pointSize`
controls the document-space height in PDF points. The template reads
`pointSize` from the manifest, so the flow — not the Java code —
decides how big each icon renders.

`assets-manifest.json` keys icons by `token` and fonts by `role`:

```json
{
  "schemaVersion": "1.0.0",
  "generatedAt": "...",
  "revisionDir": "examples/cv-reference/revisions/revision-003",
  "icons": {
    "phone": {
      "iconSet":   "mdi:phone",
      "file":      "assets/icons/phone.svg",
      "format":    "svg",
      "fallbackReason": null,
      "size":      64,
      "pointSize": 9,
      "color":     "#181818",
      "pickedBy":  "preferred"
    }
  },
  "fonts": {
    "heading": {
      "role":         "heading",
      "family":       "Poppins",
      "fontName":     "POPPINS",
      "source":       "graphcompose-bundled",
      "status":       "ok",
      "registration": "default-fonts"
    }
  }
}
```

## How icons are picked

1. If the request gives an explicit `iconSet` (e.g. `mdi:phone`), that
   icon is downloaded directly.
2. Otherwise the resolver calls
   `https://api.iconify.design/search?query=...&prefixes=mdi,tabler,...`
   and picks the first match that lives in the request's preferred set
   priority list.
3. If no preferred set matches, the resolver falls back to the broad
   `search?query=` result and takes the first hit. The choice is
   recorded in the manifest under `pickedBy: "preferred" | "search" |
   "explicit"`.

SVGs are downloaded from `api.iconify.design/<prefix>/<name>.svg` with
the requested `color` (and `height` on the PNG fallback). Every Iconify
HTTP request uses a fresh per-attempt `AbortSignal.timeout` (default
`15000` ms, configurable via `GRAPHCOMPOSE_HTTP_TIMEOUT_MS`) and bounded
exponential backoff retries (default `3` attempts, configurable via
`GRAPHCOMPOSE_HTTP_MAX_ATTEMPTS`; base/max delay via
`GRAPHCOMPOSE_HTTP_BASE_DELAY_MS` / `GRAPHCOMPOSE_HTTP_MAX_DELAY_MS`).
Transient network/timeout failures, HTTP `429` (honoring bounded
`Retry-After`), and HTTP `5xx` are retried; non-429 `4xx` responses fail
fast without retrying.

## Icon download cache (perf)

Every icon download goes through
[`src/icon-cache.mjs`](src/icon-cache.mjs) — a content-addressed
cache keyed on `sha256(prefix, name, size, color)`. The four-tuple
is what determines the bytes Iconify returns, so same key = same
icon = the HTTP roundtrip is skipped on the second-and-after runs.

The default cache root is resolved dynamically outside the install tree
(never under `tools/asset-resolver/.cache/`, so read-only plugin
installs work without failing on write):

1. `GRAPHCOMPOSE_CACHE_DIR` → `<dir>/icons`
2. `PLUGIN_DATA` → `<dir>/cache/icons`
3. `CLAUDE_PLUGIN_DATA` → `<dir>/cache/icons`
4. Fallback → `~/.cache/graphcompose-flow/icons`

Cache layout:

```text
<cache-root>/<sha256>.svg   (key: prefix, name, colour)
<cache-root>/<sha256>.png   (key: prefix, name, colour, size)
```

Cache writes go through a unique per-write temporary file beside the
target, retry transient Windows `EPERM`/`EBUSY` renames, and clean up
the temporary file on error.

The cache is fully transparent to the CLI: the existing
`asset-resolver` entry point still produces an identical
`assets-manifest.json` and identical icon bytes under
`<revision>/assets/icons/`. The only visible difference is in the
log:

```text
[asset-resolver] cache HIT mdi:phone -> 71851a6ed98d
[asset-resolver] cache MISS mdi:email -> a4f0b91ce... (downloading)
```

Cache lifetime: per-machine, regenerable, stored outside the repository
and plugin install tree. CI rebuilds on first run of a fresh runner.

Effect: on a typical revision chain (`cv-reference` has 8 revisions
each requesting ~9 icons), the 1st revision downloads 9 icons and
later revisions with unchanged `asset-request.json` icons get all 9
from cache. A pure `data-only` revision pays zero seconds in HTTP.

## Playwright fallback (optional)

If an icon request includes `"visual": true` and the CLI is invoked
with `--playwright`, the resolver opens
`https://icon-sets.iconify.design/?query=<token>` in headless Chromium,
captures a screenshot next to the icon manifest, and reads the
top-listed `data-icon` attribute as the suggested pick. The resolver
then downloads that pick through the normal HTTP API path.

Playwright is an OPTIONAL peer dependency. Install with:

```powershell
npm install --no-save playwright
npx playwright install chromium
```

If `playwright` cannot be imported, the visual fallback is skipped and
the HTTP API path runs as usual. The flow does not break.

## How fonts are resolved

| Source                  | What the resolver does | Template-side registration |
|---|---|---|
| `standard14`            | Verify family is one of Helvetica / Times / Courier. | None — always available. |
| `graphcompose-bundled`  | Verify family appears in `DefaultFonts.googleFamilies()` and map to a `FontName.*` constant. | `DefaultFonts.library(doc)` already loads them; reference via `FontName.POPPINS` etc. |
| `google-fonts`          | Mark as `manual_drop_required` and emit a clear note. | Drop TTFs into `assets/fonts/` and register via `FontFamilyDefinition.files(...)`. |

The bundled list is derived dynamically from `com.demcha.compose.font.FontName`
in the active `skills/versions/graphcompose-*` API surface pack (`api/authoring.json`
for 2.3+ bundles, `api-surface.json` for 2.2), checking in order: explicit
`--version` / `--skill-pack`, `GRAPHCOMPOSE_VERSION` / `GRAPHCOMPOSE_SKILL_PACK`,
`resolved-version.json` above the revision directory, and finally the highest
available 2.2+ pack (35 bundled Google Fonts in 2.2–2.6; pre-2.2 lines without
JSON API surfaces also fall back to the highest 2.2+ pack). When
`skills/versions/` is unavailable, [google-fonts.mjs](./src/google-fonts.mjs)
falls back to the frozen 35-family 2.2+ table.

## CLI

```powershell
node tools\asset-resolver\src\cli.mjs `
  --revision examples\cv-reference\revisions\revision-003 `
  [--request examples\cv-reference\revisions\revision-003\asset-request.json] `
  [--version <ver>] [--skill-pack <pack>] `
  [--playwright]
```

- `--revision` (required) – revision folder; the resolver writes into
  `<revision>/assets/` and `<revision>/assets-manifest.json`.
- `--request` (optional) – path to the request JSON; defaults to
  `<revision>/asset-request.json`.
- `--playwright` (optional) – enable visual fallback for icons whose
  request entry has `"visual": true`. No-op if `playwright` is not
  installed.
- `--version` / `--skill-pack` (optional) – select a specific GraphCompose
  version line or skill pack when resolving bundled Google Fonts (defaults to
  `resolved-version.json` above `--revision`, then the highest installed 2.2+
  pack).

## Images (`images[]`)

`asset-request.json` may include an optional `images` array for non-icon
artwork (photographs, logos, signature scans). When `images` is non-empty, the
resolver creates `<revision>/assets/images/` and checks each entry:

- The destination name is the basename of `file`, else the entry's `token` /
  `id` / `name` (with the extension of `path`, `source` or `format` when it has
  none, so `header.portrait` becomes `header.portrait.png`), else the basename
  of `path`, else `image-<n>`. Only `.png`/`.jpg`/`.jpeg`/`.svg`/`.webp` count
  as an extension. Two entries that would land on one file fail the request.
- If that file already exists in `<revision>/assets/images/`, it logs `ok`. An
  entry whose name has no extension also accepts `<name>.png`, `.jpg`, `.jpeg`,
  `.svg` or `.webp`. Names are matched exactly, case included; a file that
  differs only in case (`Logo.png` for `logo.png`) is reported and never
  overwritten.
- Otherwise it copies the first of `path`, `file`, `source` that names an image
  of the destination's type (`.jpg` and `.jpeg` are one type; a destination
  without an extension takes any of the five and keeps it) inside the revision
  directory, or its project root when the revision lives under
  `<project>/revisions/<id>`. The copy is atomic; escaping symlinks and
  junctions are refused, and a dangling link or a loop of links counts as
  missing.
- Otherwise it logs `manual_drop_required` with the expected destination.

`file` and `path` are locations: path traversal, backslashes, absolute paths
and drive letters fail the request. `source` is provenance (`user-supplied`, a
URL, `reference crop: top-right`); it is used as a place to copy from only when
it is itself a safe relative path, and is otherwise ignored.

The manifest is checked against the schema before any icon or image file is
replaced, so a refused manifest leaves the revision's assets as they were.

To stay strictly compliant with `schemas/assets-manifest.schema.json`
(`additionalProperties: false`), `assets-manifest.json` never adds an
unschematized top-level `images` key.

## Failure mode

The resolver is intentionally strict so the agent chain catches
mistakes before they reach Template Coder. It fails (non-zero exit)
when:

- `asset-request.json` is missing, malformed, has duplicate
  tokens/roles/image identifiers, or contains unsafe identifiers or paths
  (path traversal `..`, `/`, `\`, colons/drive letters, NUL/control characters,
  Windows reserved device names like `CON`/`NUL`/`COM1`, malformed Iconify
  `prefix:name` segments, or an icon `color` that is not `#RRGGBB`/`#RRGGBBAA`)
- An unknown CLI flag is passed
- An iconify HTTP call returns a non-2xx response or empty body
- `tools/schema-validate` is not installed (`npm run setup`) or
  `assets-manifest.json` fails AJV validation against
  `schemas/assets-manifest.schema.json` (leaving any prior manifest untouched)

A `manual_drop_required` font or image is NOT a failure — the resolver records
or logs the drop instruction for the Template Coder.
