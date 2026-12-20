#!/usr/bin/env node
// Diagnóstico dos tokens (só leitura). Repositório público: não imprime token, id nem nome de cliente.
const pages = JSON.parse(process.env.META_PAGE_TOKENS || '{}');
const appTok = `${process.env.META_APP_ID}|${process.env.META_APP_SECRET}`;
const fmt = (t) => (t ? new Date(t * 1000).toISOString() : 'nunca');
let n = 0;
for (const v of Object.values(pages)) {
  n++;
  const token = typeof v === 'string' ? v : v.token;
  const u = new URL('https://graph.facebook.com/v26.0/debug_token');
  u.searchParams.set('input_token', token);
  u.searchParams.set('access_token', appTok);
  const j = await (await fetch(u)).json();
  const d = j.data || {};
  console.log(`conta ${n}: valido=${d.is_valid} tipo=${d.type} expira=${fmt(d.expires_at)} acesso_dados_expira=${fmt(d.data_access_expires_at)} emitido=${fmt(d.issued_at)}`);
  console.log(`  permissoes: ${(d.scopes || []).join(',')}`);
  if (d.error || j.error) console.log(`  erro: ${String((d.error || j.error).message || '').replace(/[A-Za-z0-9_|-]{30,}/g, '***').slice(0, 200)}`);
}
console.log(`contas: ${n}`);
