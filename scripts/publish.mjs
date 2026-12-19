#!/usr/bin/env node
// Robô de publicação: lê posts agendados do repositório de dados e publica no
// Facebook e no Instagram pela Graph API. Regra de ouro: no máximo UMA vez.
// Antes de falar com a Meta, o robô grava (e dá push) um "claim" do alvo;
// se algo ficar ambíguo, marca "unknown" e avisa, em vez de repostar.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const MAX_ATTEMPTS = 3;
const IMG_EXT = new Set(['.jpg', '.jpeg', '.png']);
const VID_EXT = new Set(['.mp4', '.mov']);
let CFG;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a); // nunca logar legenda/nome de cliente (log público)

export class MetaError extends Error {
  constructor(msg, info = {}) {
    super(msg);
    Object.assign(this, info);
  }
}

// ---------- HTTP ----------
async function call(url, { method = 'GET', params = {}, form, headers = {}, body, token } = {}) {
  const u = new URL(url);
  const init = { method, headers: { ...headers } };
  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
    if (token) u.searchParams.set('access_token', token);
  } else if (form) {
    for (const [k, v] of Object.entries(params)) form.set(k, String(v));
    if (token) form.set('access_token', token);
    init.body = form;
  } else if (body !== undefined) {
    init.body = body;
  } else {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) p.set(k, String(v));
    if (token) p.set('access_token', token);
    init.body = p;
  }
  let res;
  try {
    res = await fetch(u, init);
  } catch (e) {
    throw new MetaError(`rede: ${e.message}`, { network: true });
  }
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok || json.error) {
    throw new MetaError(json.error?.message || `HTTP ${res.status}`, {
      status: res.status,
      code: json.error?.code,
      transient: Boolean(json.error?.is_transient) || res.status >= 500,
    });
  }
  return json;
}

// só para passos que podem ser repetidos sem efeito colateral visível
async function safe(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (!(e.network || e.transient)) throw e;
      await sleep(CFG.retryDelayMs * (i + 1));
    }
  }
  throw last;
}

// ---------- mídia ----------
function mediaInfo(rel) {
  const abs = path.join(CFG.dataDir, rel);
  const ext = path.extname(rel).toLowerCase();
  const kind = IMG_EXT.has(ext) ? 'image' : VID_EXT.has(ext) ? 'video' : null;
  return { rel, abs, ext, kind, name: path.basename(rel) };
}
const readBuf = (m) => fs.readFileSync(m.abs);

// ---------- Facebook ----------
async function fbPhotoUnpublished(page, m) {
  const form = new FormData();
  form.set('source', new Blob([readBuf(m)]), m.name);
  form.set('published', 'false');
  const r = await safe(() => call(`${CFG.graph}/${page.id}/photos`, { method: 'POST', form, token: page.token }));
  return r.id;
}

async function fbVideoSession(page, edge, m, description, ctx) {
  const buf = readBuf(m);
  const start = await safe(() => call(`${CFG.graph}/${page.id}/${edge}`, { method: 'POST', params: { upload_phase: 'start' }, token: page.token }));
  const up = await safe(() => call(start.upload_url, {
    method: 'POST',
    headers: { Authorization: `OAuth ${page.token}`, offset: '0', file_size: String(buf.length) },
    body: buf,
  }));
  if (up.success === false) throw new MetaError('upload do vídeo recusado');
  const params = edge === 'video_reels'
    ? { upload_phase: 'finish', video_id: start.video_id, video_state: 'PUBLISHED', description }
    : { upload_phase: 'finish', video_id: start.video_id };
  ctx.stage = 'committing';
  await call(`${CFG.graph}/${page.id}/${edge}`, { method: 'POST', params, token: page.token });
  // confere o processamento (best effort)
  for (let i = 0; i < CFG.pollTries; i++) {
    try {
      const s = await call(`${CFG.graph}/${start.video_id}`, { params: { fields: 'status' }, token: page.token });
      const st = s.status?.video_status;
      if (st === 'ready') return { id: start.video_id };
      if (st === 'error') throw new MetaError('a Meta recusou o vídeo ao processar');
    } catch (e) { if (!(e.network || e.transient)) throw e; }
    await sleep(CFG.pollDelayMs);
  }
  return { id: start.video_id, note: 'processando na Meta' };
}

async function publishFacebook(post, page, ctx) {
  const m = mediaInfo(post.media[0]);
  const caption = post.caption || '';
  if (post.type === 'post' && m.kind === 'image') {
    const form = new FormData();
    form.set('source', new Blob([readBuf(m)]), m.name);
    form.set('caption', caption);
    form.set('published', 'true');
    ctx.stage = 'committing';
    const r = await call(`${CFG.graph}/${page.id}/photos`, { method: 'POST', form, token: page.token });
    return { id: r.post_id || r.id };
  }
  if (post.type === 'post' && m.kind === 'video') {
    const form = new FormData();
    form.set('source', new Blob([readBuf(m)]), m.name);
    form.set('description', caption);
    ctx.stage = 'committing';
    const r = await call(`${CFG.graph}/${page.id}/videos`, { method: 'POST', form, token: page.token });
    return { id: r.id };
  }
  if (post.type === 'reel') return fbVideoSession(page, 'video_reels', m, caption, ctx);
  if (post.type === 'story' && m.kind === 'image') {
    const photoId = await fbPhotoUnpublished(page, m);
    ctx.stage = 'committing';
    const r = await call(`${CFG.graph}/${page.id}/photo_stories`, { method: 'POST', params: { photo_id: photoId }, token: page.token });
    return { id: r.post_id || photoId };
  }
  if (post.type === 'story' && m.kind === 'video') return fbVideoSession(page, 'video_stories', m, '', ctx);
  throw new MetaError(`combinação não suportada no Facebook: ${post.type}/${m.kind}`);
}

// ---------- Instagram ----------
async function igWaitReady(containerId, token) {
  for (let i = 0; i < CFG.pollTries; i++) {
    const r = await safe(() => call(`${CFG.graph}/${containerId}`, { params: { fields: 'status_code,status' }, token }));
    if (r.status_code === 'FINISHED') return;
    if (r.status_code === 'ERROR' || r.status_code === 'EXPIRED') throw new MetaError(`Instagram recusou a mídia (${r.status || r.status_code})`);
    await sleep(CFG.pollDelayMs);
  }
  throw new MetaError('Instagram demorou demais para processar a mídia');
}

async function publishInstagram(post, page, igId, ctx) {
  const m = mediaInfo(post.media[0]);
  const isStory = post.type === 'story';
  const base = isStory ? {} : { caption: post.caption || '' };
  let container;
  if (m.kind === 'image') {
    // o Instagram só aceita imagem por link público: sobe como foto NÃO publicada na Página
    const photoId = await fbPhotoUnpublished(page, m);
    const info = await safe(() => call(`${CFG.graph}/${photoId}`, { params: { fields: 'images' }, token: page.token }));
    const url = info.images?.[0]?.source;
    if (!url) throw new MetaError('não consegui o link temporário da imagem');
    const params = { ...base, image_url: url };
    if (isStory) params.media_type = 'STORIES';
    container = await safe(() => call(`${CFG.graph}/${igId}/media`, { method: 'POST', params, token: page.token }));
  } else {
    const buf = readBuf(m);
    const params = { ...base, media_type: isStory ? 'STORIES' : 'REELS', upload_type: 'resumable' };
    if (!isStory) params.share_to_feed = 'true';
    container = await safe(() => call(`${CFG.graph}/${igId}/media`, { method: 'POST', params, token: page.token }));
    const target = container.uri || `https://rupload.facebook.com/ig-api-upload/${CFG.version}/${container.id}`;
    const up = await safe(() => call(target, {
      method: 'POST',
      headers: { Authorization: `OAuth ${page.token}`, offset: '0', file_size: String(buf.length) },
      body: buf,
    }));
    if (up.success === false) throw new MetaError('upload do vídeo recusado pelo Instagram');
  }
  await igWaitReady(container.id, page.token);
  ctx.stage = 'committing';
  const pub = await call(`${CFG.graph}/${igId}/media_publish`, { method: 'POST', params: { creation_id: container.id }, token: page.token });
  let permalink;
  try {
    const info = await call(`${CFG.graph}/${pub.id}`, { params: { fields: 'permalink' }, token: page.token });
    permalink = info.permalink;
  } catch { /* só confirmação extra */ }
  return { id: pub.id, url: permalink };
}

// ---------- validação ----------
export function validate(post) {
  const errs = [];
  if (!['post', 'reel', 'story'].includes(post.type)) errs.push(`tipo inválido: ${post.type}`);
  if (!Array.isArray(post.targets) || !post.targets.length) errs.push('sem destinos');
  for (const t of post.targets || []) if (!['facebook', 'instagram'].includes(t)) errs.push(`destino inválido: ${t}`);
  if (!Array.isArray(post.media) || post.media.length !== 1) errs.push('use exatamente 1 arquivo de mídia (carrossel ainda não suportado)');
  if (Number.isNaN(Date.parse(post.scheduled_at))) errs.push('data inválida');
  const m = post.media?.[0] ? mediaInfo(post.media[0]) : null;
  if (m) {
    if (!m.kind) errs.push(`formato não suportado: ${m.ext}`);
    else if (!fs.existsSync(m.abs)) errs.push(`arquivo não encontrado: ${m.rel}`);
    else {
      const mb = fs.statSync(m.abs).size / 1048576;
      if (m.kind === 'image' && mb > 8) errs.push(`imagem com ${mb.toFixed(1)}MB (máx. 8MB)`);
      if (m.kind === 'video' && mb > 500) errs.push(`vídeo com ${mb.toFixed(0)}MB (máx. 500MB)`);
      if (post.type === 'reel' && m.kind !== 'video') errs.push('reel precisa de vídeo');
    }
  }
  if ((post.targets || []).includes('instagram')) {
    const c = post.caption || '';
    if (c.length > 2200) errs.push('legenda do Instagram passa de 2200 caracteres');
    if ((c.match(/#/g) || []).length > 30) errs.push('mais de 30 hashtags (limite do Instagram)');
  }
  return errs;
}

// ---------- estado / git ----------
function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: CFG.dataDir, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', ...opts });
}
function postStatus(post) {
  const rs = post.targets.map((t) => post.results[t] || { status: 'pending', attempts: 0 });
  if (rs.every((r) => r.status === 'published')) return 'published';
  const open = rs.some((r) => r.status === 'pending' || r.status === 'publishing' || (r.status === 'failed' && r.attempts < MAX_ATTEMPTS));
  if (open) return 'scheduled';
  return rs.some((r) => r.status === 'published') ? 'partial' : 'failed';
}
function savePost(post) {
  post.updated_at = new Date().toISOString();
  post.status = postStatus(post);
  fs.writeFileSync(post._file, JSON.stringify({ ...post, _file: undefined }, null, 2) + '\n');
}
function persist(message) {
  if (!CFG.persist) return true;
  for (let i = 0; i < 5; i++) {
    try {
      git(['add', '-A', 'posts']);
      try { git(['commit', '-m', message]); } catch (e) { if (!/nothing to commit/.test(String(e.stdout) + String(e.stderr))) throw e; }
      try { git(['pull', '--rebase', '--autostash', 'origin', 'HEAD']); } catch { /* sem conflito normalmente: 1 arquivo por post */ }
      git(['push', 'origin', 'HEAD']);
      return true;
    } catch (e) {
      log(`push falhou (tentativa ${i + 1}): ${String(e.stderr || e.message).split('\n')[0]}`);
      try { execFileSync('sleep', ['2']); } catch { /* */ }
    }
  }
  return false;
}
function loadPosts() {
  const dir = path.join(CFG.dataDir, 'posts');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
    const file = path.join(dir, f);
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    p._file = file;
    p.results ||= {};
    return p;
  });
}

// ---------- principal ----------
export async function run(env = process.env) {
  CFG = {
    version: env.GRAPH_VERSION || 'v23.0',
    dataDir: path.resolve(env.DATA_DIR || 'data'),
    graceMs: Number(env.GRACE_HOURS || 12) * 3600e3,
    persist: env.PERSIST_GIT !== '0',
    dry: env.DRY_RUN === '1',
    retryDelayMs: Number(env.RETRY_DELAY_MS || 3000),
    pollDelayMs: Number(env.POLL_DELAY_MS || 5000),
    pollTries: Number(env.POLL_TRIES || 40),
    now: env.NOW_ISO ? Date.parse(env.NOW_ISO) : Date.now(),
  };
  CFG.graph = `https://graph.facebook.com/${CFG.version}`;
  if (CFG.persist) {
    git(['config', 'user.name', 'agendador-bot']);
    git(['config', 'user.email', 'agendador-bot@users.noreply.github.com']);
  }
  const clients = JSON.parse(fs.readFileSync(path.join(CFG.dataDir, 'clients.json'), 'utf8'));
  const pages = env.META_PAGE_TOKENS ? JSON.parse(env.META_PAGE_TOKENS) : {};
  const posts = loadPosts().sort((a, b) => Date.parse(a.scheduled_at) - Date.parse(b.scheduled_at));
  const summary = { published: 0, failed: 0, unknown: 0, missed: 0 };

  // recuperação: alvo que ficou "publishing" = execução interrompida -> não repostar
  for (const post of posts) {
    for (const t of post.targets || []) {
      const r = post.results[t];
      if (r?.status === 'publishing') {
        r.status = 'unknown';
        r.error = 'execução interrompida no meio da publicação: conferir manualmente na rede antes de reagendar';
        savePost(post); persist(`unknown ${post.id}`);
        summary.unknown++;
        log(`ALERTA ${post.id}/${t}: estado incerto`);
      }
    }
  }

  for (const post of posts) {
    const sched = Date.parse(post.scheduled_at);
    if (!(sched <= CFG.now)) continue;
    for (const target of post.targets || []) {
      const r = (post.results[target] ||= { status: 'pending', attempts: 0 });
      if (!['pending', 'failed'].includes(r.status) || r.attempts >= MAX_ATTEMPTS) continue;
      if (CFG.now - sched > CFG.graceMs) {
        r.status = 'missed';
        r.error = 'passou do horário e não foi publicado (tolerância excedida)';
        savePost(post); persist(`missed ${post.id}`); summary.missed++;
        log(`ALERTA ${post.id}/${target}: perdeu o horário`);
        continue;
      }
      const errs = validate(post);
      const client = clients[post.client];
      const page = client && pages[client.page_id];
      if (!errs.length && !client) errs.push(`cliente desconhecido: ${post.client}`);
      if (!errs.length && !page) errs.push('sem token para a Página desse cliente (rodar "trocar-token")');
      const igId = client?.ig_user_id || page?.ig;
      if (!errs.length && target === 'instagram' && !igId) errs.push('Página sem Instagram profissional ligado');
      if (errs.length) {
        r.status = 'failed'; r.attempts = MAX_ATTEMPTS; r.error = errs.join('; ');
        savePost(post); persist(`invalid ${post.id}`); summary.failed++;
        log(`ERRO ${post.id}/${target}: validação`);
        continue;
      }
      if (CFG.dry) { log(`[dry-run] publicaria ${post.id} em ${target}`); continue; }

      // claim: grava e dá push ANTES de falar com a Meta
      r.status = 'publishing'; r.attempts += 1; r.claimed_at = new Date().toISOString(); delete r.error;
      savePost(post);
      if (!persist(`claim ${post.id} ${target}`)) {
        r.status = 'failed'; r.attempts -= 1; r.error = 'não consegui gravar o estado no GitHub; nada foi publicado';
        savePost(post);
        summary.failed++; log(`ERRO ${post.id}/${target}: claim não gravado`);
        continue;
      }
      const ctx = { stage: 'preparing' };
      const creds = { id: client.page_id, token: page.token };
      try {
        const out = target === 'facebook'
          ? await publishFacebook(post, creds, ctx)
          : await publishInstagram(post, creds, igId, ctx);
        r.status = 'published'; r.result = out; r.published_at = new Date().toISOString();
        summary.published++; log(`OK ${post.id}/${target}`);
      } catch (e) {
        const ambiguous = ctx.stage === 'committing' && (e.network || e.transient);
        r.status = ambiguous ? 'unknown' : 'failed';
        r.error = ambiguous
          ? `resposta incerta da Meta no envio final (${e.message}); conferir na rede antes de reagendar`
          : `${e.message}${e.code ? ` (código ${e.code})` : ''}`;
        summary[ambiguous ? 'unknown' : 'failed']++;
        log(`${ambiguous ? 'ALERTA' : 'ERRO'} ${post.id}/${target}: ${e.code ? `código ${e.code}` : 'falha'}`);
      }
      savePost(post);
      if (!persist(`${r.status} ${post.id} ${target}`)) log(`ALERTA ${post.id}: resultado não gravado no GitHub`);
    }
  }
  log(`resumo: publicados=${summary.published} falhas=${summary.failed} incertos=${summary.unknown} perdidos=${summary.missed}`);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then((s) => { process.exit(s.failed + s.unknown + s.missed > 0 ? 1 : 0); })
    .catch((e) => { console.error('falha geral do robô:', e.message); process.exit(2); });
}
