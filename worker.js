// Sketchfab Bridge: website + MCP server for free downloadable Sketchfab models. One file, no dependencies.
// Needs one secret: SECRET (any long random password). Your Sketchfab token is encrypted into your private URL; nothing is stored.
const API = 'https://api.sketchfab.com/v3';
const SORTS = { relevance: '', likes: '-likeCount', views: '-viewCount', newest: '-publishedAt' };
const FORMATS = ['glb', 'gltf', 'usdz', 'obj', 'stl'];
const CATEGORIES = ['animals-pets', 'architecture', 'art-abstract', 'cars-vehicles', 'characters-creatures', 'cultural-heritage-history', 'electronics-gadgets', 'fashion-style', 'food-drink', 'furniture-home', 'music', 'nature-plants', 'news-politics', 'people', 'places-travel', 'science-technology', 'sports-fitness', 'weapons-military'];

// ---------- encryption ----------
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const b64url = (u8) => b64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function aes(env) {
  if (!env.SECRET || env.SECRET.length < 16) throw new HttpError(500, 'Set a SECRET variable (16+ characters) in the Worker settings first.');
  return crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode(env.SECRET)), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function seal(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(env), enc.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + body.length); out.set(iv); out.set(body, 12); return b64url(out);
}
async function open(env, s) {
  const key = await aes(env);
  try { const u = unb64url(s); return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.slice(0, 12) }, key, u.slice(12)))); }
  catch { throw new HttpError(401, 'This link or key is not valid. Connect again on the website.'); }
}
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// ---------- Sketchfab ----------
async function sf(path, token) {
  const r = await fetch(API + path, { headers: token ? { Authorization: 'Token ' + token } : {} });
  if (r.status === 429) throw new HttpError(429, 'Sketchfab rate limit reached. Wait a while and try again.');
  if (!r.ok) throw new HttpError(r.status, `Sketchfab answered ${r.status}${r.status === 401 ? ' (token rejected)' : r.status === 403 ? ' (not allowed to download this model)' : ''}.`);
  return r.json();
}
const pickThumb = (m, want) => [...(m.thumbnails?.images || [])].sort((a, b) => Math.abs(a.width - want) - Math.abs(b.width - want))[0]?.url;
function summary(m) {
  const author = m.user?.displayName || m.user?.username || 'unknown', license = m.license?.label || 'see model page';
  return { uid: m.uid, name: m.name, author, license, likes: m.likeCount, views: m.viewCount, faces: m.faceCount, animations: m.animationCount, thumbnail: pickThumb(m, 400), url: m.viewerUrl,
    credit: `"${m.name}" by ${author} (${m.viewerUrl}), license: ${license}` };
}
// License is deliberately NOT an eligibility filter. Only an explicit paid price or
// an explicit non-downloadable flag can exclude a model.
function hasPaidPrice(model) {
  const price = model?.price;
  if (price == null || price === '' || price === false) return false;
  if (typeof price === 'number') return price > 0;
  if (typeof price === 'string') {
    const numeric = price.replace(/[^0-9.+-]/g, '');
    if (!numeric) return true; // Unknown non-empty price value: fail closed.
    const amount = Number(numeric);
    return !Number.isFinite(amount) || amount > 0;
  }
  if (typeof price === 'object') {
    const amount = price.amount ?? price.value ?? price.price;
    return amount === undefined ? true : hasPaidPrice({ price: amount });
  }
  return Boolean(price);
}
function isEligibleModel(model) {
  return model?.isDownloadable !== false && !hasPaidPrice(model);
}
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}
async function search(token, a) {
  const q = new URLSearchParams({ type: 'models', downloadable: 'true', count: String(Math.min(Math.max(+a.count || 24, 1), 24)) });
  if (a.query) q.set('q', String(a.query));
  const sort = SORTS[a.sort || 'relevance']; if (sort) q.set('sort_by', sort);
  if (a.category) q.set('categories', a.category);
  if (a.animated === true || a.animated === 'true') q.set('animated', 'true');
  if (a.staffpicked === true || a.staffpicked === 'true') q.set('staffpicked', 'true');
  if (a.max_faces) q.set('max_face_count', String(+a.max_faces));
  if (a.cursor) q.set('cursor', a.cursor);
  const d = await sf('/search?' + q, token);
  // Sketchfab's downloadable=true query handles downloadability; keep a local
  // guard for explicit flags and paid listings. Never filter on license.
  return { models: (d.results || []).filter(isEligibleModel).map(summary), next_cursor: d.cursors?.next || null };
}
const getModel = (token, uid) => { if (!/^[a-f0-9]{32}$/i.test(uid)) throw new HttpError(400, 'Bad model uid: ' + uid); return sf('/models/' + uid, token); };
async function downloadInfo(token, uid) {
  const m = await getModel(token, uid);
  if (!isEligibleModel(m)) throw new HttpError(403, 'That model is paid or not downloadable.');
  return { model: summary(m), files: await sf(`/models/${uid}/download`, token) };
}

// ---------- GLB -> OBJ / STL (also sent to the browser with toString) ----------
function parseGlb(buf) {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB file');
  let off = 12, json = null, bin = null;
  while (off < buf.byteLength) {
    const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true), chunk = new Uint8Array(buf, off + 8, len);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk)); else if (type === 0x004e4942) bin = chunk;
    off += 8 + len;
  }
  return { json, bin };
}
function readAccessor(g, i) {
  const a = g.json.accessors[i], v = g.json.bufferViews[a.bufferView];
  if (!v || a.sparse) throw new Error('unsupported mesh data (sparse accessor); use GLB instead');
  const n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type];
  const T = { 5120: ['getInt8', 1, 127], 5121: ['getUint8', 1, 255], 5122: ['getInt16', 2, 32767], 5123: ['getUint16', 2, 65535], 5125: ['getUint32', 4, 1], 5126: ['getFloat32', 4, 1] }[a.componentType];
  const dv = new DataView(g.bin.buffer, g.bin.byteOffset + (v.byteOffset || 0) + (a.byteOffset || 0)), stride = v.byteStride || n * T[1], out = new Float64Array(a.count * n);
  for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) { const x = dv[T[0]](k * stride + c * T[1], true); out[k * n + c] = a.normalized ? x / T[2] : x; }
  return out;
}
function glbTriangles(buf) {
  const g = parseGlb(buf), j = g.json;
  if ((j.extensionsRequired || []).some((e) => /draco|meshopt/i.test(e))) throw new Error('compressed mesh; use GLB instead');
  const mul = (a, b) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
  const local = (n) => {
    if (n.matrix) return n.matrix;
    const [x, y, z, w] = n.rotation || [0, 0, 0, 1], [sx, sy, sz] = n.scale || [1, 1, 1], [tx, ty, tz] = n.translation || [0, 0, 0];
    return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0, 2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0, 2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, tx, ty, tz, 1];
  };
  const parts = [];
  const walk = (ni, parent) => {
    const node = j.nodes[ni], m = mul(parent, local(node));
    if (node.mesh !== undefined) {
      const M = node.skin !== undefined ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] : m; // skinned meshes: bind pose
      for (const p of j.meshes[node.mesh].primitives) {
        if ((p.mode ?? 4) !== 4) continue;
        const pos = readAccessor(g, p.attributes.POSITION), count = pos.length / 3, w = new Float64Array(pos.length);
        for (let i = 0; i < count; i++) { const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]; for (let r = 0; r < 3; r++) w[i * 3 + r] = M[r] * x + M[4 + r] * y + M[8 + r] * z + M[12 + r]; }
        const idx = p.indices !== undefined ? readAccessor(g, p.indices) : Float64Array.from({ length: count }, (_, i) => i);
        const det = M[0] * (M[5] * M[10] - M[6] * M[9]) - M[4] * (M[1] * M[10] - M[2] * M[9]) + M[8] * (M[1] * M[6] - M[2] * M[5]);
        if (det < 0) for (let i = 0; i + 2 < idx.length; i += 3) { const t = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = t; }
        parts.push({ pos: w, idx, uv: p.attributes.TEXCOORD_0 !== undefined ? readAccessor(g, p.attributes.TEXCOORD_0) : null });
      }
    }
    for (const c of node.children || []) walk(c, m);
  };
  const roots = j.scenes?.[j.scene || 0]?.nodes || j.nodes.map((_, i) => i);
  for (const r of roots) walk(r, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return parts;
}
function glbToObj(buf) {
  const out = ['# converted from GLB (geometry and UVs only, no textures)']; let v = 1, t = 1, k = 0;
  for (const p of glbTriangles(buf)) {
    out.push('o part' + k++);
    for (let i = 0; i < p.pos.length; i += 3) out.push(`v ${+p.pos[i].toFixed(6)} ${+p.pos[i + 1].toFixed(6)} ${+p.pos[i + 2].toFixed(6)}`);
    if (p.uv) for (let i = 0; i < p.uv.length; i += 2) out.push(`vt ${+p.uv[i].toFixed(6)} ${+(1 - p.uv[i + 1]).toFixed(6)}`);
    for (let i = 0; i + 2 < p.idx.length; i += 3) out.push('f ' + [0, 1, 2].map((c) => p.uv ? `${p.idx[i + c] + v}/${p.idx[i + c] + t}` : p.idx[i + c] + v).join(' '));
    v += p.pos.length / 3; if (p.uv) t += p.uv.length / 2;
  }
  return new TextEncoder().encode(out.join('\n') + '\n');
}
function glbToStl(buf) {
  const parts = glbTriangles(buf), n = parts.reduce((s, p) => s + Math.floor(p.idx.length / 3), 0), out = new Uint8Array(84 + n * 50), dv = new DataView(out.buffer);
  dv.setUint32(80, n, true); let o = 84;
  for (const p of parts) for (let i = 0; i + 2 < p.idx.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => { const q = p.idx[i + k] * 3; return [p.pos[q], p.pos[q + 1], p.pos[q + 2]]; });
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const nr = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]], l = Math.hypot(...nr) || 1;
    [nr.map((x) => x / l), a, b, c].forEach((vec) => vec.forEach((x) => { dv.setFloat32(o, x, true); o += 4; })); o += 2;
  }
  return out;
}

// ---------- download ----------
const slug = (s) => (s || 'model').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'model';
const fileName = (model, fmt) => `${slug(model.name)}-${model.uid.slice(0, 6)}.${fmt === 'gltf' ? 'gltf.zip' : fmt}`;
async function serveFile(env, ticket) {
  const t = await open(env, ticket);
  if (Date.now() > t.e) throw new HttpError(410, 'This download link expired. Ask for a new one.');
  const { model, files } = await downloadInfo(t.t, t.u);
  const convert = t.f === 'obj' || t.f === 'stl', src = files[convert ? 'glb' : t.f];
  if (!src) throw new HttpError(404, `This model has no ${convert ? 'GLB to convert' : t.f}. Available: ${Object.keys(files).join(', ')}`);
  const max = (+env.CONVERT_MAX_MB || 15) * 1048576;
  if (convert && src.size > max) throw new HttpError(413, `Model is ${(src.size / 1048576).toFixed(1)} MB, too big to convert here. Download GLB, or convert on the website.`);
  const r = await fetch(src.url);
  if (!r.ok) throw new HttpError(502, 'Sketchfab file server answered ' + r.status);
  const headers = { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${fileName(model, t.f)}"`, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'private, no-store' };
  if (!convert) return new Response(r.body, { headers }); // streamed straight through
  let data; try { data = (t.f === 'obj' ? glbToObj : glbToStl)(await r.arrayBuffer()); } catch (e) { throw new HttpError(422, 'Could not convert: ' + e.message); }
  return new Response(data, { headers });
}
const link = async (env, origin, token, uid, fmt) => `${origin}/dl/${await seal(env, { t: token, u: uid, f: fmt, e: Date.now() + 24 * 3600e3 })}`;

// ---------- GitHub release upload (for clients that can reach github.com but not this Worker) ----------
async function gh(env, url, init = {}) {
  return fetch(url, { ...init, headers: { Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'sketchfab-bridge', ...init.headers } });
}
async function toGithub(env, model, src, name) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) throw new HttpError(500, 'Set GITHUB_TOKEN and GITHUB_REPO in the Worker settings first.');
  // The repo is public, so only upload licenses that allow resharing.
  if (!/^CC/i.test(model.license)) throw new HttpError(403, `License "${model.license}" may not allow public resharing; not uploaded.`);
  const rel = await gh(env, `https://api.github.com/repos/${env.GITHUB_REPO}/releases/tags/models`);
  if (!rel.ok) throw new HttpError(502, `GitHub release "models" not reachable (${rel.status}).`);
  const { id } = await rel.json();
  const publicUrl = `https://github.com/${env.GITHUB_REPO}/releases/download/models/${name}`;
  const file = await fetch(src.url);
  if (!file.ok) throw new HttpError(502, 'Sketchfab file server answered ' + file.status);
  const length = +file.headers.get('content-length') || src.size;
  const up = await gh(env, `https://uploads.github.com/repos/${env.GITHUB_REPO}/releases/${id}/assets?name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file.body.pipeThrough(new FixedLengthStream(length)),
  });
  if (up.status !== 201 && up.status !== 422) throw new HttpError(502, 'GitHub upload failed: ' + up.status); // 422: already uploaded
  return publicUrl;
}

// ---------- MCP ----------
const str = { type: 'string' }, bool = { type: 'boolean' }, uids = (max) => ({ type: 'array', items: str, minItems: 1, maxItems: max, description: `Model uids from search_models (max ${max} per call; call again for more).` });
const TOOLS = [
  { name: 'search_models', description: 'Search free downloadable Sketchfab models. Set thumbnails=true to SEE them before choosing. Run several searches for several different objects.',
    inputSchema: { type: 'object', properties: { query: str, sort: { type: 'string', enum: Object.keys(SORTS), description: 'relevance (default), likes, views, newest' }, category: { type: 'string', enum: CATEGORIES }, animated: bool, staffpicked: bool, max_faces: { type: 'integer', description: 'Keep models light, e.g. 30000' }, count: { type: 'integer', description: '1-24, default 12' }, cursor: str, thumbnails: { type: 'boolean', description: 'Attach thumbnail images (first 12 results)' } } } },
  { name: 'preview_thumbnails', description: 'Get thumbnail images for many models at once, to compare and choose.', inputSchema: { type: 'object', properties: { uids: uids(16) }, required: ['uids'] } },
  { name: 'download_models', description: 'Get download links (valid 24 h) for one or many models. Then fetch each url with curl/fetch and save it under the given filename. Keep the credit line: most licenses require attribution.',
    inputSchema: { type: 'object', properties: { uids: uids(12), format: { type: 'string', enum: FORMATS, description: 'glb (default, textured, best), gltf (zip), usdz, obj, stl (geometry only)' }, to_github: { type: 'boolean', description: 'Also upload to the public GitHub repo and return github_url. Use when the Worker domain is blocked. Not for obj/stl.' } }, required: ['uids'] } },
];
async function thumbBlocks(models) {
  // Keep concurrent outgoing requests below Cloudflare Workers' connection cap.
  const out = await mapLimit(models, 4, async (m, i) => {
    try {
      const r = await fetch(m.thumbnail); if (!r.ok) throw 0;
      const data = new Uint8Array(await r.arrayBuffer()); if (data.length > 200000) throw 0;
      return [{ type: 'text', text: `#${i + 1} ${m.name} | uid ${m.uid} | likes ${m.likes} views ${m.views} faces ${m.faces} | ${m.license}` }, { type: 'image', data: b64(data), mimeType: (r.headers.get('content-type') || 'image/jpeg').split(';')[0] }];
    } catch { return [{ type: 'text', text: `#${i + 1} ${m.name} | uid ${m.uid} | (no thumbnail) ${m.thumbnail || ''}` }]; }
  });
  return out.flat();
}
async function callTool(env, origin, token, name, a) {
  const text = (o) => ({ type: 'text', text: JSON.stringify(o, null, 1) });
  if (name === 'search_models') {
    const res = await search(token, { ...a, count: a.count || 12 });
    const content = [text(res)];
    if (a.thumbnails) content.push(...await thumbBlocks(res.models.slice(0, 12)));
    return content;
  }
  if (name === 'preview_thumbnails') {
    const checked = await mapLimit(a.uids.slice(0, 16), 4, async (uid) => {
      try {
        const model = await getModel(token, uid);
        return isEligibleModel(model) ? { model: summary(model) } : { uid, error: 'Paid or not downloadable; preview skipped.' };
      } catch (e) { return { uid, error: e.message }; }
    });
    const blocked = checked.filter((x) => x.error).map((x) => text({ uid: x.uid, error: x.error }));
    const models = checked.filter((x) => x.model).map((x) => x.model);
    return [...blocked, ...await thumbBlocks(models)];
  }
  if (name === 'download_models') {
    const fmt = a.format || 'glb'; if (!FORMATS.includes(fmt)) throw new HttpError(400, 'Unknown format ' + fmt);
    const results = await mapLimit(a.uids.slice(0, 12), 3, async (uid) => {
      try {
        const { model, files } = await downloadInfo(token, uid), src = files[fmt === 'obj' || fmt === 'stl' ? 'glb' : fmt];
        if (!src) return { uid, error: `no ${fmt}; available: ${Object.keys(files).join(', ')}` };
        const github_url = a.to_github && fmt !== 'obj' && fmt !== 'stl' ? await toGithub(env, model, src, fileName(model, fmt)) : undefined;
        return { github_url, uid, name: model.name, filename: fileName(model, fmt), format: fmt, size_mb: +(src.size / 1048576).toFixed(2), url: await link(env, origin, token, uid, fmt), credit: model.credit };
      } catch (e) { return { uid, error: e.message }; }
    });
    return [text({ how_to: 'curl -L -o <filename> "<url>"', results })];
  }
  throw new HttpError(400, 'Unknown tool ' + name);
}
async function mcp(request, env, origin, key) {
  if (request.method !== 'POST') return new Response('MCP endpoint: POST only', { status: 405, headers: { Allow: 'POST' } });
  const token = (await open(env, key)).t;
  let msg; try { msg = await request.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  const one = async (m) => {
    if (m.id === undefined) return null; // notification
    const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'sketchfab-bridge', version: '1.0.0' } });
    if (m.method === 'ping') return ok({});
    if (m.method === 'tools/list') return ok({ tools: TOOLS });
    if (m.method === 'tools/call') {
      try { return ok({ content: await callTool(env, origin, token, m.params.name, m.params.arguments || {}) }); }
      catch (e) { return ok({ content: [{ type: 'text', text: e.message }], isError: true }); }
    }
    return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } };
  };
  const res = Array.isArray(msg) ? (await Promise.all(msg.map(one))).filter(Boolean) : await one(msg);
  return !res || (Array.isArray(res) && !res.length) ? new Response(null, { status: 202 }) : json(res);
}

// ---------- website ----------
function page() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sketchfab Bridge</title><style>
:root{color-scheme:dark}body{margin:0;background:#101318;color:#e8eaf0;font:15px system-ui,sans-serif;padding:14px}input,select,button{font:inherit;color:inherit;background:#1b2029;border:1px solid #333b49;border-radius:8px;padding:8px 10px}
button{cursor:pointer;background:#2b5fd9;border-color:#2b5fd9}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px}#grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:10px}
.card{background:#1b2029;border-radius:10px;overflow:hidden;border:2px solid transparent}.card.on{border-color:#5b8cff}.card img{width:100%;aspect-ratio:16/9;object-fit:cover;display:block;cursor:pointer}.card div{padding:8px;font-size:13px}.muted{color:#9aa3b5}a{color:#8fb0ff}#url{flex:1;min-width:200px}#msg{min-height:20px}</style></head><body>
<h2>Sketchfab Bridge</h2>
<div class="row" id="connectRow"><input id="token" type="password" placeholder="Paste your Sketchfab API token" size="34"><button id="connect">Connect</button><a href="https://sketchfab.com/settings/password" target="_blank" rel="noopener">Where is my token?</a></div>
<div class="row" id="urlRow" hidden><input id="url" readonly><button id="copy">Copy connector URL</button><button id="forget">Disconnect</button></div>
<div class="row"><input id="q" placeholder="Search free models" size="24"><select id="sort"><option value="relevance">Relevance</option><option value="likes">Most liked</option><option value="views">Most viewed</option><option value="newest">Newest</option></select>
<select id="category"><option value="">All categories</option>${CATEGORIES.map((c) => `<option>${c}</option>`).join('')}</select><label><input type="checkbox" id="animated"> Animated</label><label><input type="checkbox" id="staffpicked"> Staff picks</label><button id="go">Search</button></div>
<div class="row"><select id="format">${FORMATS.map((f) => `<option>${f}</option>`).join('')}</select><button id="dl">Download selected</button><span id="n" class="muted">0 selected</span></div>
<div id="msg" class="muted"></div><div id="grid"></div><p><button id="more" hidden>Load more</button></p>
<script>
const __name=(f)=>f;
${parseGlb}\n${readAccessor}\n${glbTriangles}\n${glbToObj}\n${glbToStl}
const $=(id)=>document.getElementById(id), sel=new Map(); let key=localStorage.getItem('sfkey')||'', cursor=null;
const say=(t)=>$('msg').textContent=t;
function connected(){ $('urlRow').hidden=!key; $('connectRow').hidden=!!key; if(key) $('url').value=location.origin+'/mcp/'+key; }
async function api(path,opt={}){ const r=await fetch(path,{...opt,headers:{'x-key':key,'content-type':'application/json'}}); const d=await r.json(); if(!r.ok) throw new Error(d.error); return d; }
$('connect').onclick=async()=>{ try{ say('Checking token...'); const d=await api('/api/connect',{method:'POST',body:JSON.stringify({token:$('token').value.trim()})}); key=d.key; localStorage.setItem('sfkey',key); $('token').value=''; connected(); say('Connected as '+d.user); }catch(e){say(e.message);} };
$('forget').onclick=()=>{ key=''; localStorage.removeItem('sfkey'); connected(); };
$('copy').onclick=()=>{ $('url').select(); navigator.clipboard.writeText($('url').value); say('Copied. Treat it like a password.'); };
async function run(more){ try{ say('Searching...'); const p=new URLSearchParams({query:$('q').value,sort:$('sort').value,category:$('category').value,animated:$('animated').checked,staffpicked:$('staffpicked').checked}); if(more&&cursor)p.set('cursor',cursor);
 const d=await api('/api/search?'+p); if(!more){$('grid').textContent='';sel.clear();count();} cursor=d.next_cursor; $('more').hidden=!cursor; d.models.forEach(card); say(d.models.length?'':'No results'); }catch(e){say(e.message);} }
function el(tag,text,cls){const e=document.createElement(tag); if(text!==undefined)e.textContent=text; if(cls)e.className=cls; return e;}
function card(m){ const c=el('div',undefined,'card'), img=el('img'); img.src=m.thumbnail; img.alt=m.name; img.loading='lazy'; const b=el('div'); const a=el('a','View'); a.href=m.url; a.target='_blank';
 b.append(el('strong',m.name),el('br'),el('span',m.author,'muted'),el('br'),el('span','\\u2665 '+m.likes+'  \\u{1F441} '+m.views+'  \\u25B3 '+m.faces,'muted'),el('br'),el('span',m.license+' ','muted'),a);
 img.onclick=()=>{ sel.has(m.uid)?sel.delete(m.uid):sel.set(m.uid,m); c.classList.toggle('on'); count(); }; c.append(img,b); $('grid').append(c); }
function count(){ $('n').textContent=sel.size+' selected'; }
function save(blob,name){ const a=el('a'); a.href=URL.createObjectURL(blob); a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),60000); }
$('dl').onclick=async()=>{ if(!key) return say('Connect your token first'); if(!sel.size) return say('Click thumbnails to select models');
 const fmt=$('format').value, convert=fmt==='obj'||fmt==='stl'; let done=0, fails=[], credits=[];
 for(const m of sel.values()){ try{ say('Downloading '+(done+1)+' of '+sel.size+': '+m.name); const d=await api('/api/link?uid='+m.uid+'&format='+(convert?'glb':fmt)); const r=await fetch(d.url); if(!r.ok) throw new Error((await r.json()).error);
   let blob, name=d.filename; if(convert){ blob=new Blob([(fmt==='obj'?glbToObj:glbToStl)(await r.arrayBuffer())]); name=name.replace(/glb$/,fmt); } else blob=await r.blob(); save(blob,name); credits.push(m.credit); }catch(e){fails.push(m.name+': '+e.message);} done++; }
 if(credits.length) save(new Blob([credits.join('\\n')]),'credits.txt'); say(fails.length?fails.join(' | '):'Done. credits.txt lists who to credit.'); };
$('go').onclick=()=>run(false); $('more').onclick=()=>run(true); $('q').onkeydown=(e)=>{if(e.key==='Enter')run(false)};
connected(); run(false);
</script></body></html>`;
}

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
export default {
  async fetch(request, env) {
    const url = new URL(request.url), p = url.pathname;
    try {
      if (p === '/') return new Response(page(), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer' } });
      if (p.startsWith('/mcp/')) return await mcp(request, env, url.origin, p.slice(5));
      if (p.startsWith('/dl/')) return await serveFile(env, p.slice(4));
      if (p === '/api/connect' && request.method === 'POST') {
        const { token } = await request.json();
        if (!/^[A-Za-z0-9._-]{16,128}$/.test(token || '')) throw new HttpError(400, 'That does not look like an API token.');
        const me = await sf('/me', token);
        return json({ key: await seal(env, { t: token }), user: me.displayName || me.username });
      }
      if (p === '/api/search') {
        const k = request.headers.get('x-key');
        return json(await search(k ? (await open(env, k)).t : null, Object.fromEntries(url.searchParams)));
      }
      if (p === '/api/link') {
        const token = (await open(env, request.headers.get('x-key') || '')).t, uid = url.searchParams.get('uid'), fmt = url.searchParams.get('format') || 'glb';
        if (!FORMATS.includes(fmt)) throw new HttpError(400, 'Unknown format');
        const model = summary(await getModel(token, uid));
        return json({ url: await link(env, url.origin, token, uid, fmt), filename: fileName(model, fmt) });
      }
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: e.message }, e.status || 500);
    }
  },
};
