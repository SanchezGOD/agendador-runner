#!/usr/bin/env node
// Troca o token curto (1h) por tokens de Página sem validade e guarda no Secret META_PAGE_TOKENS.
// Não imprime tokens nem nomes de clientes (o log deste repositório é público).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const V = process.env.GRAPH_VERSION || 'v23.0';
const G = `https://graph.facebook.com/${V}`;
const { META_APP_ID: appId, META_APP_SECRET: secret, META_SHORT_TOKEN: short, GITHUB_REPOSITORY: repo } = process.env;
if (!appId || !secret || !short || !repo) { console.error('faltam secrets: META_APP_ID, META_APP_SECRET, META_SHORT_TOKEN'); process.exit(2); }

async function get(url, params) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const res = await fetch(u);
  const j = await res.json();
  if (!res.ok || j.error) throw new Error(`${j.error?.message || res.status} (código ${j.error?.code ?? '?'})`);
  return j;
}

const long = await get(`${G}/oauth/access_token`, {
  grant_type: 'fb_exchange_token', client_id: appId, client_secret: secret, fb_exchange_token: short,
});
const accounts = await get(`${G}/me/accounts`, {
  fields: 'id,name,access_token,instagram_business_account{id,username}', limit: '200', access_token: long.access_token,
});

const tokens = {};
const contas = [];
for (const p of accounts.data || []) {
  const dbg = await get(`${G}/debug_token`, { input_token: p.access_token, access_token: `${appId}|${secret}` });
  tokens[p.id] = { token: p.access_token, ig: p.instagram_business_account?.id || null };
  contas.push({
    page_id: p.id, nome: p.name,
    ig_user_id: p.instagram_business_account?.id || null,
    ig_usuario: p.instagram_business_account?.username || null,
    expira: dbg.data?.expires_at ? new Date(dbg.data.expires_at * 1000).toISOString() : 'nunca',
    permissoes: dbg.data?.scopes || [],
  });
}
if (!contas.length) { console.error('nenhuma Página encontrada: o token precisa de pages_show_list e acesso às Páginas'); process.exit(1); }

execFileSync('gh', ['secret', 'set', 'META_PAGE_TOKENS', '--repo', repo], { input: JSON.stringify(tokens), stdio: ['pipe', 'inherit', 'inherit'] });

// lista de contas SEM tokens, no repositório privado de dados (para eu montar o clients.json)
const dir = path.resolve(process.env.DATA_DIR || 'data');
fs.writeFileSync(path.join(dir, 'contas.json'), JSON.stringify(contas, null, 2) + '\n');
const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'inherit' });
git('config', 'user.name', 'agendador-bot'); git('config', 'user.email', 'agendador-bot@users.noreply.github.com');
git('add', 'contas.json');
try { git('commit', '-m', 'contas conectadas'); git('pull', '--rebase', 'origin', 'HEAD'); git('push', 'origin', 'HEAD'); } catch { console.log('contas.json sem mudanças'); }
console.log(`ok: ${contas.length} Página(s), ${contas.filter((c) => c.ig_user_id).length} com Instagram; todos sem validade: ${contas.every((c) => c.expira === 'nunca')}`);
