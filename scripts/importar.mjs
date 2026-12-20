#!/usr/bin/env node
// Importa o que já está publicado nas contas (Facebook e Instagram), mesmo o que não foi
// feito por este sistema, e grava em externos/<cliente>.json no repositório de dados.
// Só leitura na Meta. Repositório público: nunca logar legenda, nome de cliente ou token.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const log = (...a) => console.log(...a);
const MAX_ITEMS = 80; // por rede e por cliente (os mais recentes)

async function get(url, params, token) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, String(v));
  u.searchParams.set('access_token', token);
  const res = await fetch(u);
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`código ${json.error?.code || res.status}${json.error?.error_subcode ? ` sub ${json.error.error_subcode}` : ''}${json.error?.code === 190 ? ` (${String(json.error.message || '').replace(/[A-Za-z0-9_-]{40,}/g, '***').slice(0, 160)})` : ''}`);
  return json;
}
async function listar(url, params, token, max = MAX_ITEMS) {
  const out = [];
  let json = await get(url, { ...params, limit: 25 }, token);
  for (;;) {
    out.push(...(json.data || []));
    if (out.length >= max || !json.paging?.next) break;
    const res = await fetch(json.paging.next);
    json = await res.json().catch(() => ({}));
    if (json.error) break;
  }
  return out.slice(0, max);
}

let sharp = null;
async function miniatura(buf, lado, q) {
  try {
    if (!sharp) sharp = (await import('sharp')).default;
    const out = await sharp(buf).resize({ width: lado, withoutEnlargement: true }).jpeg({ quality: q }).toBuffer();
    return 'data:image/jpeg;base64,' + out.toString('base64');
  } catch (e) { DIAG.imagem = String(e.message).split('\n')[0].slice(0, 120); return null; }
}
const DIAG = {};
async function baixar(url) {
  if (!url) return null;
  try {
    const res = await fetch(url);
    if (!res.ok) { DIAG.http = res.status; return null; }
    return Buffer.from(await res.arrayBuffer());
  } catch (e) { DIAG.fetch = e.message.slice(0, 80); return null; }
}

function idsNossos(dataDir) {
  const ids = new Set();
  const dir = path.join(dataDir, 'posts');
  if (!fs.existsSync(dir)) return ids;
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (o.result && o.result.id) ids.add(String(o.result.id));
    for (const v of Object.values(o)) walk(v);
  };
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try { walk(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).results); } catch { /* */ }
  }
  return ids;
}

const tipoIG = (m) => {
  if (m.media_product_type === 'STORY') return 'story';
  if (m.media_product_type === 'REELS') return 'reel';
  if (m.media_type === 'CAROUSEL_ALBUM') return 'carousel';
  return 'post';
};

export async function importar(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || 'data');
  const version = env.GRAPH_VERSION || 'v23.0';
  const graph = `https://graph.facebook.com/${version}`;
  const clients = JSON.parse(fs.readFileSync(path.join(dataDir, 'clients.json'), 'utf8'));
  const pages = env.META_PAGE_TOKENS ? JSON.parse(env.META_PAGE_TOKENS) : {};
  const quais = (env.IMPORT_CLIENTS || 'vividia,bomdacanastra,dratende').split(',').map((s) => s.trim()).filter(Boolean);
  const nossos = idsNossos(dataDir);
  fs.mkdirSync(path.join(dataDir, 'externos'), { recursive: true });
  let total = 0, falhas = 0;

  for (const slug of quais) {
    const c = clients[slug];
    const page = c && pages[c.page_id];
    if (!page) { log('sem token para um cliente'); falhas++; continue; }
    const file = path.join(dataDir, 'externos', `${slug}.json`);
    let antes = { items: [] };
    try { antes = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* primeira vez */ }
    const cache = new Map(antes.items.map((i) => [i.id, i]));
    const itens = [];
    const vistos = [];
    const tentar = async (nome, fn) => {
      try { const r = await fn(); vistos.push(nome); return r; } catch (e) { log(`falha ao ler ${nome}: ${e.message}`); falhas++; return null; }
    };

    const fb = await tentar('facebook', () => listar(`${graph}/${c.page_id}/published_posts`, { fields: 'id,message,created_time,permalink_url,full_picture,status_type' }, page.token));
    for (const p of fb || []) {
      if (nossos.has(String(p.id))) continue;
      itens.push({ id: `fb-${p.id}`, network: 'facebook', kind: /video|reel/.test(p.status_type || '') ? 'reel' : 'post', caption: p.message || '', at: p.created_time, url: p.permalink_url, state: 'published', src: p.full_picture });
    }
    const fbAg = await tentar('facebook-agendados', () => listar(`${graph}/${c.page_id}/scheduled_posts`, { fields: 'id,message,scheduled_publish_time,full_picture' }, page.token, 40));
    for (const p of fbAg || []) {
      if (nossos.has(String(p.id))) continue;
      itens.push({ id: `fb-${p.id}`, network: 'facebook', kind: 'post', caption: p.message || '', at: new Date((p.scheduled_publish_time || 0) * 1000).toISOString(), url: null, state: 'scheduled', src: p.full_picture });
    }
    if (c.ig_user_id) {
      const campos = 'id,caption,media_type,media_product_type,permalink,timestamp,thumbnail_url,media_url';
      const ig = await tentar('instagram', () => listar(`${graph}/${c.ig_user_id}/media`, { fields: campos }, page.token));
      const st = await tentar('stories', () => listar(`${graph}/${c.ig_user_id}/stories`, { fields: campos }, page.token, 50));
      for (const m of [...(ig || []), ...(st || [])]) {
        if (nossos.has(String(m.id))) continue;
        itens.push({ id: `ig-${m.id}`, network: 'instagram', kind: tipoIG(m), caption: m.caption || '', at: m.timestamp, url: m.permalink, state: 'published', src: m.thumbnail_url || m.media_url });
      }
    }

    // mantém o que já existia de uma leitura que falhou; remove o que sumiu das leituras que deram certo
    const rede = (i) => (i.state === 'scheduled' ? 'facebook-agendados' : i.network === 'facebook' ? 'facebook' : i.kind === 'story' ? 'stories' : 'instagram');
    for (const i of antes.items) if (!vistos.includes(rede(i)) && !itens.some((x) => x.id === i.id)) itens.push({ ...i, src: null });

    const final = [];
    for (const i of itens) {
      const ant = cache.get(i.id);
      let thumb = ant?.thumb || null, big = ant?.big || null;
      if (!thumb && i.src) {
        const buf = await baixar(i.src);
        if (buf) { thumb = await miniatura(buf, 150, 60); big = await miniatura(buf, 400, 55); }
      }
      const { src, ...resto } = i;
      final.push({ ...resto, thumb, big });
    }
    final.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    fs.writeFileSync(file, JSON.stringify({ updated_at: new Date().toISOString(), items: final }) + '\n');
    total += final.length;
  }
  log(`importados: ${total} itens, ${falhas} falha(s)`);
  if (Object.keys(DIAG).length) log('diagnóstico das miniaturas:', JSON.stringify(DIAG));

  if (env.PERSIST_GIT !== '0') {
    const git = (a) => execFileSync('git', a, { cwd: dataDir, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    git(['config', 'user.name', 'agendador-bot']);
    git(['config', 'user.email', 'agendador-bot@users.noreply.github.com']);
    git(['add', '-A', 'externos']);
    try { git(['commit', '-m', 'importar publicados']); } catch (e) {
      if (/nothing to commit/.test(String(e.stdout) + String(e.stderr))) return { total, falhas };
      throw e;
    }
    for (let i = 0; i < 5; i++) {
      try { try { git(['pull', '--rebase', '--autostash', 'origin', 'HEAD']); } catch { /* */ } git(['push', 'origin', 'HEAD']); return { total, falhas }; }
      catch { execFileSync('sleep', ['2']); }
    }
    throw new Error('não consegui gravar no GitHub');
  }
  return { total, falhas };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  importar().then((r) => { if (r.falhas) process.exitCode = 1; }).catch((e) => { console.error(e.message); process.exit(1); });
}
