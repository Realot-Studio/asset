# Sketchfab Bridge
Website + MCP connector for free downloadable Sketchfab models, on Cloudflare Workers. Works with the website closed.

## Set up (browser only)
1. Cloudflare dashboard > Workers & Pages > create a Worker from the "Hello World" template, name it `sketchfab-bridge`, deploy.
2. Edit code > delete everything > paste all of `worker.js` > Deploy.
3. Worker Settings > Variables and Secrets > add a **Secret** named `SECRET`: any long random password (16+ characters). Deploy.
4. Open your `https://sketchfab-bridge.<you>.workers.dev`, paste your Sketchfab **API token** (sketchfab.com/settings/password), Connect, **Copy connector URL**.
5. In Claude: add a custom connector and paste that URL.

For Claude to save the files in its own computer, allow your `...workers.dev` domain in Claude's code execution network settings.

## Tools
- `search_models` (sort: relevance, likes, views, newest; `thumbnails: true` shows pictures; max 12 pictures)
- `preview_thumbnails` (up to 16 uids)
- `download_models` (up to 12 uids; glb, gltf, usdz, obj, stl) returns secure download links valid 24 hours

## Good to know
- The connector URL contains your token, encrypted. Anyone who has the URL can use it: keep it private. Change `SECRET` to kill all old URLs and links.
- The ONLY model eligibility checks are: the model is downloadable and its price is not greater than zero. There is NO license-based filtering: models are returned regardless of license, and the license label is shown only as metadata. You are still responsible for following the creator's license terms when using an asset; the tools include an attribution line where available. FBX is not offered as an output format.
- OBJ and STL are converted from GLB: geometry and UV coordinates only, no textures or materials; rigged models are exported in bind pose. Sparse accessors and Draco/meshopt-compressed meshes are not supported by this converter. On the Worker the default conversion limit is 15 MB (`CONVERT_MAX_MB`), and larger conversions may exceed the free plan's CPU budget. The website converts in your browser instead.
- MCP bulk operations return secure download URLs and credit lines; they do not embed the full 3D file bytes in the MCP response. Claude (or another MCP client) must fetch each returned URL using its own file/network capability to save the model. For Claude Code, allow your `workers.dev` domain in code-execution network settings. A remote custom connector by itself does not transfer files into Claude's local project folder.
- Bulk calls are processed with bounded concurrency to fit Cloudflare Workers' outgoing-connection limits. Sketchfab rate-limits downloads; very large bulk runs may still get `429` and should be retried.
