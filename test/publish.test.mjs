// Teste com a Meta simulada (a Meta de verdade não é alcançável daqui).
// Roda: node test/publish.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { run, loop, validate } from '../scripts/publish.mjs';

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agendador-'));
const remote = path.join(tmp, 'remote.git');
const work = path.join(tmp, 'data');
execFileSync('git', ['init', '--bare', '-q', remote]);
execFileSync('git', ['clone', '-q', remote, work], { stdio: 'ignore' });
sh(work, 'config', 'user.name', 't'); sh(work, 'config', 'user.email', 't@t');

fs.mkdirSync(path.join(work, 'posts'));
fs.mkdirSync(path.join(work, 'media/cli'), { recursive: true });
fs.writeFileSync(path.join(work, 'media/cli/a.jpg'), Buffer.from('imagem'));
fs.writeFileSync(path.join(work, 'media/cli/r.mp4'), Buffer.from('video'));
fs.writeFileSync(path.join(work, 'clients.json'), JSON.stringify({ cli: { nome: 'Cliente', page_id: 'PAGE' } }));
const mk = (id, type, media, targets, when) => fs.writeFileSync(path.join(work, 'posts', `${id}.json`), JSON.stringify({
  id, client: 'cli', type, targets, caption: 'oi #teste', media: [media], scheduled_at: when, status: 'scheduled', results: {},
}));
mk('p1', 'post', 'media/cli/a.jpg', ['facebook', 'instagram'], '2026-12-20T18:00:00-03:00');
mk('p2', 'reel', 'media/cli/r.mp4', ['facebook', 'instagram'], '2026-12-20T18:00:00-03:00');
mk('p3', 'story', 'media/cli/a.jpg', ['facebook', 'instagram'], '2026-12-20T18:00:00-03:00');
mk('futuro', 'post', 'media/cli/a.jpg', ['facebook'], '2026-12-25T18:00:00-03:00');
mk('velho', 'post', 'media/cli/a.jpg', ['facebook'], '2026-12-10T18:00:00-03:00');
mk('ruim', 'reel', 'media/cli/a.jpg', ['instagram'], '2026-12-20T18:00:00-03:00');
sh(work, 'add', '-A'); sh(work, 'commit', '-qm', 'init'); sh(work, 'push', '-q', 'origin', 'HEAD');

// ---- Meta simulada ----
const calls = [];
let failFinalOnce = false;
let storyCalls = 0, failStoryAt = 0, chN = 0;
const bodies = [];
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const p = u.pathname.replace(/^\/v[\d.]+/, '');
  const method = init.method || 'GET';
  calls.push(`${method} ${u.host}${p}`);
  const ok = (o) => new Response(JSON.stringify(o), { status: 200 });
  if (method === 'DELETE') return ok({ success: true });
  const body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body instanceof FormData ? Object.fromEntries([...init.body].map(([k, v]) => [k, typeof v === 'string' ? v : '<file>'])) : {};
  if (p === '/PAGE/photos') return body.published === 'false' ? ok({ id: 'ph1' }) : ok({ id: 'ph2', post_id: 'PAGE_ph2' });
  if (p === '/ph1') return ok({ images: [{ source: 'https://cdn.exemplo/x.jpg' }] });
  if (p === '/PAGE/photo_stories') {
    storyCalls++;
    if (storyCalls === failStoryAt) return new Response(JSON.stringify({ error: { message: 'story recusado', code: 100 } }), { status: 400 });
    return ok({ success: true, post_id: 'st' + storyCalls });
  }
  if (p === '/PAGE/feed') { bodies.push(body); return ok({ id: 'PAGE_feed1' }); }
  if (p === '/PAGE/video_reels') return body.upload_phase === 'start' ? ok({ video_id: 'v1', upload_url: 'https://rupload.facebook.com/video-upload/v1' }) : ok({ success: true });
  if (p === '/video-upload/v1') return ok({ success: true });
  if (p === '/v1') return ok({ status: { video_status: 'ready' } });
  if (p === '/IG/media') {
    bodies.push({ ig: body });
    if (body.media_type === 'CAROUSEL') return ok({ id: 'car1' });
    if (body.is_carousel_item) return ok({ id: 'ch' + (++chN) });
    return body.upload_type === 'resumable' ? ok({ id: 'c1', uri: 'https://rupload.facebook.com/ig-api-upload/c1' }) : ok({ id: 'c2' });
  }
  if (p === '/ig-api-upload/c1') return ok({ success: true });
  if (/^\/(c\d+|ch\d+|car\d+)$/.test(p)) return ok({ status_code: 'FINISHED' });
  if (p === '/IG/media_publish') {
    if (failFinalOnce) { failFinalOnce = false; throw new TypeError('socket caiu'); }
    return ok({ id: 'm1' });
  }
  if (p === '/m1') return ok({ permalink: 'https://instagram.com/p/xyz' });
  return new Response(JSON.stringify({ error: { message: `rota não simulada ${p}`, code: 1 } }), { status: 400 });
};

const env = {
  DATA_DIR: work, NOW_ISO: '2026-12-20T18:03:00-03:00', RETRY_DELAY_MS: '1', POLL_DELAY_MS: '1',
  META_PAGE_TOKENS: JSON.stringify({ PAGE: { token: 'TKN', ig: 'IG' } }),
};
const read = (id) => JSON.parse(fs.readFileSync(path.join(work, 'posts', `${id}.json`), 'utf8'));

// 1) primeira execução
let s = await run(env);
assert.equal(s.published, 6, 'p1,p2,p3 em fb+ig');
assert.equal(read('p1').status, 'published');
assert.equal(read('p2').results.instagram.status, 'published');
assert.equal(read('p3').results.facebook.result.id, 'st1');
assert.equal(read('p1').results.instagram.result.url, 'https://instagram.com/p/xyz');
assert.equal(read('futuro').status, 'scheduled', 'futuro não publica');
assert.equal(read('futuro').results.facebook, undefined);
assert.equal(read('velho').results.facebook.status, 'missed', 'passou da tolerância');
assert.equal(read('ruim').results.instagram.status, 'failed', 'reel com imagem é rejeitado antes de chamar a Meta');
assert.match(read('ruim').results.instagram.error, /reel precisa de vídeo/);
assert.equal(s.failed, 1); assert.equal(s.missed, 1);

// 2) estado foi para o "remoto" (push)
const check = path.join(tmp, 'check');
execFileSync('git', ['clone', '-q', remote, check]);
assert.equal(JSON.parse(fs.readFileSync(path.join(check, 'posts/p1.json'))).status, 'published');

// 3) segunda execução não duplica nada
const before = calls.length;
s = await run(env);
assert.equal(s.published, 0);
assert.equal(calls.length - before, 0, 'nenhuma chamada nova à Meta');

// 4) falha ambígua no envio final -> unknown, e nunca retenta sozinho
mk('p4', 'post', 'media/cli/a.jpg', ['instagram'], '2026-12-20T18:00:00-03:00');
failFinalOnce = true;
s = await run(env);
assert.equal(read('p4').results.instagram.status, 'unknown');
const n = calls.length;
await run(env);
assert.equal(calls.length, n, 'unknown não é reenviado');

// 5) execução interrompida (claim sem resultado) -> unknown, não reposta
mk('p5', 'post', 'media/cli/a.jpg', ['facebook'], '2026-12-20T18:00:00-03:00');
const p5 = read('p5'); p5.results.facebook = { status: 'publishing', attempts: 1 };
fs.writeFileSync(path.join(work, 'posts/p5.json'), JSON.stringify(p5));
const n2 = calls.length;
s = await run(env);
assert.equal(read('p5').results.facebook.status, 'unknown');
assert.equal(calls.length, n2);

// 6) dry-run não chama a Meta
mk('p6', 'post', 'media/cli/a.jpg', ['facebook'], '2026-12-20T18:00:00-03:00');
const n3 = calls.length;
await run({ ...env, DRY_RUN: '1' });
assert.equal(calls.length, n3);
assert.equal(read('p6').results.facebook?.status ?? 'pending', 'pending');

// 7) validações
assert.ok(validate({ type: 'post', targets: ['instagram'], media: ['media/cli/a.jpg'], scheduled_at: 'x', caption: '#a '.repeat(31) }).some((e) => /30 hashtags/.test(e)));

// 8) carrossel (3 imagens) no Facebook e no Instagram
const mk2 = (id, type, media, targets, extra = {}) => fs.writeFileSync(path.join(work, 'posts', `${id}.json`), JSON.stringify({
  id, client: 'cli', type, targets, caption: 'legenda #x', media, scheduled_at: '2026-12-20T18:00:00-03:00', status: 'scheduled', results: {}, ...extra,
}));
const imgs = ['media/cli/a.jpg', 'media/cli/a.jpg', 'media/cli/a.jpg'];
mk2('car', 'carousel', imgs, ['facebook', 'instagram']);
bodies.length = 0;
s = await run(env);
assert.equal(read('car').status, 'published');
const fbFeed = bodies.find((b) => b['attached_media[0]']);
assert.ok(fbFeed && fbFeed['attached_media[2]'] && !fbFeed['attached_media[3]'], '3 fotos anexadas no Facebook');
assert.equal(bodies.filter((b) => b.ig?.is_carousel_item).length, 3, '3 filhos no Instagram');
assert.equal(bodies.filter((b) => b.ig?.media_type === 'CAROUSEL').length, 1);
mk2('carv', 'carousel', ['media/cli/a.jpg', 'media/cli/r.mp4'], ['facebook']);
await run(env);
assert.match(read('carv').results.facebook.error, /só funciona no Instagram/);
mk2('car1', 'carousel', ['media/cli/a.jpg'], ['instagram']);
await run(env);
assert.match(read('car1').results.instagram.error, /2 a 10/);

// 9) sequência de stories: 3 imagens; o 2º falha na primeira vez no Facebook
mk2('seq', 'story', imgs, ['facebook', 'instagram']);
storyCalls = 0; failStoryAt = 2;
s = await run(env);
let seq = read('seq');
assert.equal(seq.results.facebook.items[0].status, 'published');
assert.equal(seq.results.facebook.items[1].status, 'failed');
assert.equal(seq.results.facebook.items[2].status, 'pending', 'não pula a ordem depois de uma falha');
assert.equal(seq.results.instagram.status, 'published', 'Instagram segue independente');
assert.equal(seq.results.instagram.items.length, 3);
assert.equal(seq.status, 'scheduled', 'ainda há tentativa pendente');
failStoryAt = 0;
const storyBefore = storyCalls;
s = await run(env);
seq = read('seq');
assert.equal(storyCalls - storyBefore, 2, 'só o 2º e o 3º foram enviados; o 1º não repete');
assert.equal(seq.results.facebook.status, 'published');
assert.equal(seq.status, 'published');
const after = storyCalls;
await run(env);
assert.equal(storyCalls, after, 'nada repetido');

// 7) plantão: fica de pé, puxa post novo do GitHub no meio do caminho e publica na hora, uma vez só
const other = path.join(tmp, 'outro');
execFileSync('git', ['clone', '-q', remote, other], { stdio: 'ignore' });
sh(other, 'config', 'user.name', 't'); sh(other, 'config', 'user.email', 't@t');
const dueAt = new Date(Date.now() + 3000).toISOString();
fs.writeFileSync(path.join(other, 'posts', 'plantao.json'), JSON.stringify({
  id: 'plantao', client: 'cli', type: 'post', targets: ['facebook'], caption: 'oi', media: ['media/cli/a.jpg'], scheduled_at: dueAt, status: 'scheduled', results: {},
}));
sh(other, 'add', '-A'); sh(other, 'commit', '-qm', 'novo post'); sh(other, 'push', '-q', 'origin', 'HEAD');
const envLoop = { ...env }; delete envLoop.NOW_ISO;
const photosBefore = calls.filter((c) => c.endsWith('/PAGE/photos')).length;
const t0 = Date.now();
const tot = await loop(envLoop, { minutes: 0.15, intervalMs: 400 });
assert.equal(tot.published, 1, 'publicou o post novo');
assert.equal(calls.filter((c) => c.endsWith('/PAGE/photos')).length - photosBefore, 1, 'uma publicação só, sem repetir');
assert.equal(read('plantao').results.facebook.status, 'published');
assert.ok(Date.now() - t0 >= 2500, 'esperou o horário, não publicou antes');
assert.match(sh(work, 'log', '-1', '--format=%s'), /.+/);

// 8) apagar no Facebook
{
  const f = path.join(work, 'posts', 'p1.json');
  const p = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(p.results.facebook.status, 'published');
  p.delete_requested = ['facebook', 'instagram'];
  fs.writeFileSync(f, JSON.stringify(p));
  sh(work, 'add', '-A'); sh(work, 'commit', '-qm', 'pedir apagar'); sh(work, 'push', '-q', 'origin', 'HEAD');
  const dels = () => calls.filter((c) => c.startsWith('DELETE ')).length;
  const d0 = dels();
  await run(env);
  assert.equal(dels() - d0, 2, 'apagou uma vez em cada rede');
  assert.ok(read('p1').results.facebook.deleted_at && read('p1').results.instagram.deleted_at, 'registrou que apagou');
  await run(env);
  assert.equal(dels() - d0, 2, 'não apaga de novo');
  assert.ok(calls.some((c) => c.startsWith('DELETE graph.facebook.com/') ), 'usa graph.facebook.com');
}

console.log('TODOS OS TESTES PASSARAM');
console.log('chamadas simuladas à Meta:', calls.length);
