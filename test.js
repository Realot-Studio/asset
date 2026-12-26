// offline test with a fake Sketchfab: node test.mjs
import worker from './worker.js';
const uid = 'a'.repeat(32);
function glb() {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), idx = new Uint16Array([0, 1, 2, 0]);
  const bin = new Uint8Array(44); bin.set(new Uint8Array(pos.buffer)); bin.set(new Uint8Array(idx.buffer), 36);
  let j = JSON.stringify({ asset: { version: '2.0' }, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, translation: [0, 2, 0] }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }, { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }], bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }], buffers: [{ byteLength: 44 }] });
  while (j.length % 4) j += ' ';
  const out = new Uint8Array(12 + 8 + j.length + 8 + 44), d = new DataView(out.buffer);
  [0x46546c67, 2, out.length, j.length, 0x4e4f534a].forEach((v, i) => d.setUint32(i * 4, v, true));
  out.set(new TextEncoder().encode(j), 20); d.setUint32(20 + j.length, 44, true); d.setUint32(24 + j.length, 0x004e4942, true); out.set(bin, 28 + j.length);
  return out;
}
const model = { uid, name: 'Test Chair', isDownloadable: true, price: 0, user: { username: 'bob' }, license: { label: 'Editorial / All Rights Reserved' }, likeCount: 5, viewCount: 9, faceCount: 1, viewerUrl: 'https://sketchfab.com/x', thumbnails: { images: [{ width: 400, url: 'https://media.test/t.jpg' }] } };
const paidUid = 'b'.repeat(32), blockedUid = 'c'.repeat(32);
const paidModel = { ...model, uid: paidUid, name: 'Paid model', price: 5 };
const blockedModel = { ...model, uid: blockedUid, name: 'Not downloadable', isDownloadable: false };
export const fake = async (u, o = {}) => {
  u = String(u); const J = (x, s = 200) => new Response(JSON.stringify(x), { status: s, headers: { 'content-type': 'application/json' } });
  if (u.startsWith('https://media.test/t')) return new Response(new Uint8Array([255, 216, 255]), { headers: { 'content-type': 'image/jpeg' } });
  if (u === 'https://media.test/m.glb') return new Response(glb());
  if (u === 'https://media.test/m.gltf.zip' || u === 'https://media.test/m.usdz') return new Response(new Uint8Array([80, 75, 3, 4]));
  if (u.includes('/search')) return J({ results: [model, paidModel, blockedModel], cursors: {} });
  const auth = o.headers?.Authorization === 'Token ' + 't'.repeat(32);
  if (u.endsWith('/me')) return auth ? J({ username: 'ethan' }) : J({}, 401);
  if (u.endsWith('/download')) return auth ? J({ glb: { url: 'https://media.test/m.glb', size: 500 }, gltf: { url: 'https://media.test/m.gltf.zip', size: 4 }, usdz: { url: 'https://media.test/m.usdz', size: 4 } }) : J({}, 401);
  const modelMatch = u.match(/\/models\/([a-f0-9]{32})/);
  if (modelMatch) return J(({ [uid]: model, [paidUid]: paidModel, [blockedUid]: blockedModel })[modelMatch[1]] || {}, 200);
  return J({}, 404);
};
if (process.argv[1].endsWith('test.mjs')) {
  globalThis.fetch = fake;
  const env = { SECRET: 'x'.repeat(32) }, O = 'https://w.test';
  const call = (path, init) => worker.fetch(new Request(O + path, init), env);
  const ok = (name, c) => { console.log(c ? 'PASS' : 'FAIL', name); if (!c) process.exitCode = 1; };
  ok('website loads', (await call('/')).status === 200);
  ok('bad token refused', (await call('/api/connect', { method: 'POST', body: JSON.stringify({ token: 'z'.repeat(32) }) })).status === 401);
  const { key } = await (await call('/api/connect', { method: 'POST', body: JSON.stringify({ token: 't'.repeat(32) }) })).json();
  ok('key does not expose token', !!key && !key.includes('tttt'));
  const rpc = async (method, params, id = 1) => (await call('/mcp/' + key, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json();
  ok('initialize', (await rpc('initialize', {})).result.serverInfo.name === 'sketchfab-bridge');
  ok('3 tools', (await rpc('tools/list')).result.tools.length === 3);
  const s = (await rpc('tools/call', { name: 'search_models', arguments: { query: 'chair', sort: 'likes', thumbnails: true } })).result.content;
  const searchModels = JSON.parse(s[0].text).models;
  ok('search hides paid + non-downloadable, but ignores license', searchModels.length === 1 && searchModels[0].license === 'Editorial / All Rights Reserved' && s.some((c) => c.type === 'image'));
  const preview = await rpc('tools/call', { name: 'preview_thumbnails', arguments: { uids: [uid, paidUid, blockedUid] } });
  ok('preview blocks only paid/non-downloadable models', preview.result.content.filter((c) => c.type === 'image').length === 1 && preview.result.content.some((c) => c.text.includes('Paid or not downloadable')));
  ok('bulk thumbnails', (await rpc('tools/call', { name: 'preview_thumbnails', arguments: { uids: [uid, uid] } })).result.content.filter((c) => c.type === 'image').length === 2);
  for (const f of ['glb', 'gltf', 'usdz', 'obj', 'stl']) {
    const d = JSON.parse((await rpc('tools/call', { name: 'download_models', arguments: { uids: [uid], format: f } })).result.content[0].text).results[0];
    const r = await call(new URL(d.url).pathname), b = new Uint8Array(await r.arrayBuffer());
    ok(f + ' download', r.status === 200 && (f === 'glb' ? b[0] === 103 : f === 'gltf' || f === 'usdz' ? b[0] === 80 && b[1] === 75 : f === 'obj' ? new TextDecoder().decode(b).includes('v 1 2 0') && new TextDecoder().decode(b).includes('f 1 2 3') : b.length === 134));
  }
  const denied = await rpc('tools/call', { name: 'download_models', arguments: { uids: [paidUid, blockedUid] } });
  const deniedResult = JSON.parse(denied.result.content[0].text);
  ok('downloads reject paid and non-downloadable models', deniedResult.results.every((x) => !!x.error));
  const fbx = await rpc('tools/call', { name: 'download_models', arguments: { uids: [uid], format: 'fbx' } });
  ok('FBX output is not offered', fbx.result.isError === true);
  ok('forged link refused', (await call('/dl/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).status === 401);
}
