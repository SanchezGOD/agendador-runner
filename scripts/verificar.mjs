#!/usr/bin/env node
// Confere (só leitura) se o publicado nas redes bate com o agendado. Repositório público:
// não imprime legenda, nome de cliente nem token; só resultados (ok/divergente) por número.
import fs from 'node:fs';
import path from 'node:path';
const dir = path.resolve(process.env.DATA_DIR || 'data');
const clients = JSON.parse(fs.readFileSync(path.join(dir, 'clients.json'), 'utf8'));
const pages = JSON.parse(process.env.META_PAGE_TOKENS || '{}');
const G = 'https://graph.facebook.com/v26.0';
const get = async (p, params, token) => {
  const u = new URL(`${G}/${p}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('access_token', token);
  const r = await fetch(u, { signal: AbortSignal.timeout(60000) });
  const j = await r.json();
  if (j.error) throw new Error(`código ${j.error.code}`);
  return j;
};
const norm = (s) => String(s || '').replace(/\r/g, '').trim();
const ids = (process.env.VERIFY_IDS || '').split(',').filter(Boolean);
let n = 0;
for (const id of ids) {
  n++;
  const post = JSON.parse(fs.readFileSync(path.join(dir, 'posts', `${id}.json`), 'utf8'));
  const c = clients[post.client];
  const tok = pages[c.page_id];
  const token = typeof tok === 'string' ? tok : tok?.token;
  const out = [`post ${n} (${post.type}, ${post.media.length} mídia)`];
  try {
    const fb = post.results?.facebook;
    if (fb?.result?.id) {
      const j = await get(fb.result.id, { fields: 'message,from{id},created_time' }, token);
      out.push(`  FB: página certa=${j.from?.id === c.page_id} legenda igual=${norm(j.message) === norm(post.caption)} criado=${j.created_time}`);
    }
    const ig = post.results?.instagram;
    if (ig?.result?.id) {
      const j = await get(ig.result.id, { fields: 'caption,media_type,username,timestamp,children{media_type}' }, token);
      out.push(`  IG: conta=${j.username} tipo=${j.media_type} legenda igual=${norm(j.caption) === norm(post.caption)} criado=${j.timestamp}`);
    }
  } catch (e) { out.push(`  erro ao conferir: ${e.message}`); }
  console.log(out.join('\n'));
}
