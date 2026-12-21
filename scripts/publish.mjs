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
    res = await fetch(u, { ...init, signal: AbortSignal.timeout(Number(process.env.FETCH_TIMEOUT_MS || 90000)) });
  } catch (e) {
    throw new MetaError(`rede: ${e.message}`, { network: true });
  }
  let text;
  try { text = await res.text(); } catch (e) { throw new MetaError(`rede: ${e.message}`, { network: true }); }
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

async function publishFacebook(unit, page, ctx) {
  if (unit.type === 'carousel') {
    const ids = [];
    for (const rel of unit.media) ids.push(await fbPhotoUnpublished(page, mediaInfo(rel)));
    const params = { message: unit.caption || '' };
    ids.forEach((id, i) => { params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id }); });
    ctx.stage = 'committing';
    const r = await call(`${CFG.graph}/${page.id}/feed`, { method: 'POST', params, token: page.token });
    return { id: r.id };
  }
  const m = mediaInfo(unit.media[0]);
  const caption = unit.caption || '';
  if (unit.type === 'post' && m.kind === 'image') {
    const form = new FormData();
    form.set('source', new Blob([readBuf(m)]), m.name);
    form.set('caption', caption);
    form.set('published', 'true');
    ctx.stage = 'committing';
    const r = await call(`${CFG.graph}/${page.id}/photos`, { method: 'POST', form, token: page.token });
    return { id: r.post_id || r.id };
  }
  if (unit.type === 'post' && m.kind === 'video') {
    const form = new FormData();
    form.set('source', new Blob([readBuf(m)]), m.name);
    form.set('description', caption);
    ctx.stage = 'committing';
    const r = await call(`${CFG.graph}/${page.id}/videos`, { method: 'POST', form, token: page.token });
    return { id: r.id };
  }
  if (unit.type === 'reel') return fbVideoSession(page, 'video_reels', m, caption, ctx);
  if (unit.type === 'story' && m.kind === 'image') {
    const photoId = await fbPhotoUnpublished(page, m);
    ctx.stage = 'committing';
    const r = await call(`${CFG.graph}/${page.id}/photo_stories`, { method: 'POST', params: { photo_id: photoId }, token: page.token });
    return { id: r.post_id || photoId };
  }
  if (unit.type === 'story' && m.kind === 'video') return fbVideoSession(page, 'video_stories', m, '', ctx);
  throw new MetaError(`combinação não suportada no Facebook: ${unit.type}/${m.kind}`);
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

async function igUploadVideo(container, m, token) {
  const buf = readBuf(m);
  const target = container.uri || `https://rupload.facebook.com/ig-api-upload/${CFG.version}/${container.id}`;
  const up = await safe(() => call(target, {
    method: 'POST',
    headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(buf.length) },
    body: buf,
  }));
  if (up.success === false) throw new MetaError('upload do vídeo recusado pelo Instagram');
}

async function igCreateContainer(page, igId, m, extra) {
  if (m.kind === 'image') {
    // o Instagram só aceita imagem por link público: sobe como foto NÃO publicada na Página
    const photoId = await fbPhotoUnpublished(page, m);
    const info = await safe(() => call(`${CFG.graph}/${photoId}`, { params: { fields: 'images' }, token: page.token }));
    const url = info.images?.[0]?.source;
    if (!url) throw new MetaError('não consegui o link temporário da imagem');
    return safe(() => call(`${CFG.graph}/${igId}/media`, { method: 'POST', params: { ...extra.image, image_url: url }, token: page.token }));
  }
  const container = await safe(() => call(`${CFG.graph}/${igId}/media`, { method: 'POST', params: { ...extra.video, upload_type: 'resumable' }, token: page.token }));
  await igUploadVideo(container, m, page.token);
  return container;
}

async function publishInstagram(unit, page, igId, ctx) {
  let container;
  if (unit.type === 'carousel') {
    const children = [];
    for (const rel of unit.media) {
      const c = await igCreateContainer(page, igId, mediaInfo(rel), {
        image: { is_carousel_item: 'true' },
        video: { media_type: 'VIDEO', is_carousel_item: 'true' },
      });
      await igWaitReady(c.id, page.token);
      children.push(c.id);
    }
    container = await safe(() => call(`${CFG.graph}/${igId}/media`, {
      method: 'POST', params: { media_type: 'CAROUSEL', children: children.join(','), caption: unit.caption || '' }, token: page.token,
    }));
  } else {
    const m = mediaInfo(unit.media[0]);
    const isStory = unit.type === 'story';
    const base = isStory ? {} : { caption: unit.caption || '' };
    container = await igCreateContainer(page, igId, m, {
      image: { ...base, ...(isStory ? { media_type: 'STORIES' } : {}) },
      video: { ...base, media_type: isStory ? 'STORIES' : 'REELS', ...(isStory ? {} : { share_to_feed: 'true' }) },
    });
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
  const n = Array.isArray(post.media) ? post.media.length : 0;
  if (!['post', 'reel', 'story', 'carousel'].includes(post.type)) errs.push(`tipo inválido: ${post.type}`);
  if (!Array.isArray(post.targets) || !post.targets.length) errs.push('sem destinos');
  for (const t of post.targets || []) if (!['facebook', 'instagram'].includes(t)) errs.push(`destino inválido: ${t}`);
  if (['post', 'reel'].includes(post.type) && n !== 1) errs.push(`${post.type} usa exatamente 1 arquivo`);
  if (post.type === 'story' && (n < 1 || n > 50)) errs.push('story usa de 1 a 50 arquivos (sequência)');
  if (post.type === 'carousel' && (n < 2 || n > 10)) errs.push('carrossel usa de 2 a 10 arquivos');
  if (Number.isNaN(Date.parse(post.scheduled_at))) errs.push('data inválida');
  for (const rel of post.media || []) {
    const m = mediaInfo(rel);
    if (!m.kind) { errs.push(`formato não suportado: ${m.ext}`); continue; }
    if (!fs.existsSync(m.abs)) { errs.push(`arquivo não encontrado: ${m.rel}`); continue; }
    const mb = fs.statSync(m.abs).size / 1048576;
    if (m.kind === 'image' && mb > 8) errs.push(`imagem ${m.name} com ${mb.toFixed(1)}MB (máx. 8MB)`);
    if (m.kind === 'video' && mb > 500) errs.push(`vídeo ${m.name} com ${mb.toFixed(0)}MB (máx. 500MB)`);
    if (post.type === 'reel' && m.kind !== 'video') errs.push('reel precisa de vídeo');
    if (post.type === 'carousel' && m.kind === 'video' && (post.targets || []).includes('facebook')) errs.push('carrossel com vídeo só funciona no Instagram (tire o facebook dos destinos)');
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

async function attemptUnit(post, target, holder, unit, creds, igId, summary, label) {
  // claim: grava e dá push ANTES de falar com a Meta (no máximo uma vez por unidade)
  holder.status = 'publishing'; holder.attempts = (holder.attempts || 0) + 1;
  holder.claimed_at = new Date().toISOString(); delete holder.error;
  savePost(post);
  if (!persist(`claim ${post.id} ${target} ${label}`.trim())) {
    holder.status = 'failed'; holder.attempts -= 1;
    holder.error = 'não consegui gravar o estado no GitHub; nada foi publicado';
    savePost(post); summary.failed++;
    log(`ERRO ${post.id}/${target}${label}: claim não gravado`);
    return holder.status;
  }
  const ctx = { stage: 'preparing' };
  try {
    const out = target === 'facebook'
      ? await publishFacebook(unit, creds, ctx)
      : await publishInstagram(unit, creds, igId, ctx);
    holder.status = 'published'; holder.result = out; holder.published_at = new Date().toISOString();
    summary.published++; log(`OK ${post.id}/${target}${label}`);
  } catch (e) {
    const ambiguous = ctx.stage === 'committing' && (e.network || e.transient);
    holder.status = ambiguous ? 'unknown' : 'failed';
    holder.error = ambiguous
      ? `resposta incerta da Meta no envio final (${e.message}); conferir na rede antes de reagendar`
      : `${e.message}${e.code ? ` (código ${e.code})` : ''}`;
    summary[ambiguous ? 'unknown' : 'failed']++;
    log(`${ambiguous ? 'ALERTA' : 'ERRO'} ${post.id}/${target}${label}: ${e.code ? `código ${e.code}` : 'falha'}`);
  }
  savePost(post);
  if (!persist(`${holder.status} ${post.id} ${target} ${label}`.trim())) log(`ALERTA ${post.id}: resultado não gravado no GitHub`);
  return holder.status;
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
    quiet: env.QUIET === '1',
  };
  CFG.graph = `https://graph.facebook.com/${CFG.version}`;
  CFG.graphDelete = `https://graph.facebook.com/${env.GRAPH_DELETE_VERSION || 'v26.0'}`; // o DELETE de mídia do Instagram é recente: usa versão nova
  if (CFG.persist) {
    git(['config', 'user.name', 'agendador-bot']);
    git(['config', 'user.email', 'agendador-bot@users.noreply.github.com']);
  }
  const clients = JSON.parse(fs.readFileSync(path.join(CFG.dataDir, 'clients.json'), 'utf8'));
  const pages = env.META_PAGE_TOKENS ? JSON.parse(env.META_PAGE_TOKENS) : {};
  const posts = loadPosts().sort((a, b) => Date.parse(a.scheduled_at) - Date.parse(b.scheduled_at));
  const summary = { published: 0, failed: 0, unknown: 0, missed: 0 };

  // recuperação: unidade que ficou "publishing" = execução interrompida -> não repostar
  for (const post of posts) {
    for (const t of post.targets || []) {
      const r = post.results[t];
      if (!r) continue;
      let hit = false;
      for (const h of [r, ...(r.items || [])]) {
        if (h.status === 'publishing') {
          h.status = 'unknown';
          h.error = 'execução interrompida no meio da publicação: conferir manualmente na rede antes de reagendar';
          hit = true; summary.unknown++;
          log(`ALERTA ${post.id}/${t}: estado incerto`);
        }
      }
      if (hit) { r.status = 'unknown'; savePost(post); persist(`unknown ${post.id}`); }
    }
  }

  // apagar: só quando o post tem "delete_requested": ["facebook", "instagram"] (um ou os dois)
  // Instagram: DELETE /{ig-media-id} (precisa da permissão instagram_manage_contents no token)
  for (const post of posts) {
    if (!Array.isArray(post.delete_requested) || CFG.dry) continue;
    for (const target of ['facebook', 'instagram']) {
      if (!post.delete_requested.includes(target)) continue;
      const r = post.results?.[target];
      if (!r || r.deleted_at) continue;
      const holders = r.items ? r.items : [r];
      const todo = holders.filter((x) => x.status === 'published' && x.result?.id && !x.deleted_at && (x.delete_attempts || 0) < 2);
      if (!todo.length) continue;
      const client = clients[post.client];
      const page = client && pages[client.page_id];
      if (!page) { r.delete_error = 'sem token para a Página desse cliente'; savePost(post); persist(`delete-erro ${post.id}`); continue; }
      const errs = [];
      for (const x of todo) {
        x.delete_attempts = (x.delete_attempts || 0) + 1;
        try {
          await safe(() => call(`${CFG.graphDelete}/${x.result.id}`, { method: 'DELETE', token: page.token }));
          x.deleted_at = new Date().toISOString();
          log(`apagado no ${target}: ${post.id}`);
        } catch (e) { errs.push(e.message); log(`ERRO ao apagar ${post.id}/${target}`); }
      }
      if (holders.filter((x) => x.status === 'published').every((x) => x.deleted_at)) { r.deleted_at = new Date().toISOString(); delete r.delete_error; }
      else r.delete_error = errs.join('; ') || 'não apagou tudo';
      savePost(post); persist(`delete ${post.id} ${target}`);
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
      const creds = { id: client.page_id, token: page.token };

      if (!(post.type === 'story' && post.media.length > 1)) {
        await attemptUnit(post, target, r, { type: post.type, caption: post.caption || '', media: post.media }, creds, igId, summary, '');
        continue;
      }
      // sequência de stories: um por vez, na ordem; se um falhar, para (não pula a ordem)
      const items = (r.items ||= post.media.map(() => ({ status: 'pending', attempts: 0 })));
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.status === 'published') continue;
        if (!['pending', 'failed'].includes(it.status) || it.attempts >= MAX_ATTEMPTS) break;
        const st = await attemptUnit(post, target, it, { type: 'story', caption: '', media: [post.media[i]] }, creds, igId, summary, `#${i + 1}`);
        if (st !== 'published') break;
      }
      if (items.every((x) => x.status === 'published')) { r.status = 'published'; delete r.error; }
      else if (items.some((x) => x.status === 'unknown')) { r.status = 'unknown'; r.error = 'um story ficou com estado incerto: conferir na rede antes de reagendar'; }
      else if (items.some((x) => x.status === 'failed' && x.attempts >= MAX_ATTEMPTS)) { r.status = 'failed'; r.attempts = MAX_ATTEMPTS; r.error = 'um story falhou 3 vezes; os seguintes não foram publicados'; }
      else { r.status = 'pending'; }
      r.published_count = items.filter((x) => x.status === 'published').length;
      savePost(post); persist(`seq ${r.status} ${post.id} ${target}`);
    }
  }
  if (!CFG.quiet || summary.published + summary.failed + summary.unknown + summary.missed > 0) {
    log(`resumo: publicados=${summary.published} falhas=${summary.failed} incertos=${summary.unknown} perdidos=${summary.missed}`);
  }
  return summary;
}

// Modo "plantão": fica de pé por N minutos, puxa posts novos do GitHub e publica na hora certa
// (o cron do GitHub atrasa de 5 a 30+ min; este laço não depende dele depois de iniciado).
export async function loop(env = process.env, { minutes = 330, intervalMs = 20000 } = {}) {
  const end = Date.now() + minutes * 60e3;
  const dataDir = path.resolve(env.DATA_DIR || 'data');
  const total = { published: 0, failed: 0, unknown: 0, missed: 0 };
  log(`plantão iniciado (${minutes} min, olhando a cada ${Math.round(intervalMs / 1000)}s)`);
  while (Date.now() < end) {
    if (env.PERSIST_GIT !== '0') {
      try { execFileSync('git', ['pull', '--rebase', '--autostash', 'origin', 'HEAD'], { cwd: dataDir, stdio: 'ignore' }); }
      catch { log('aviso: não consegui atualizar os posts do GitHub nesta volta'); }
    }
    const s = await run({ ...env, QUIET: '1' });
    for (const k of Object.keys(total)) total[k] += s[k];
    // falha de um item não derruba o plantão: o item é tentado de novo (máx. 3x) nas próximas voltas; espera mais antes de tentar outra vez
    await new Promise((r) => setTimeout(r, s.failed > 0 ? Math.max(intervalMs, 60000) : intervalMs));
  }
  log(`plantão encerrado: publicados=${total.published} falhas=${total.failed} incertos=${total.unknown} perdidos=${total.missed}`);
  return total;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const go = process.env.LOOP_MINUTES ? loop(process.env, { minutes: Number(process.env.LOOP_MINUTES) }) : run();
  go.then((s) => { process.exit(s.unknown + s.missed > 0 || (!process.env.LOOP_MINUTES && s.failed > 0) ? 1 : 0); })
    .catch((e) => { console.error('falha geral do robô:', e.message); process.exit(2); });
}
