// Diagnóstico pontual: tenta apagar UMA mídia do Instagram com token de Página e com token de usuário.
// Não imprime tokens nem legendas; só o resultado de cada tentativa.
const { MEDIA_ID, PAGE_ID, META_PAGE_TOKENS, META_SHORT_TOKEN } = process.env;
const pages = JSON.parse(META_PAGE_TOKENS || '{}');
const pageTok = pages[PAGE_ID]?.token;
async function t(label, url, method, token) {
  const u = new URL(url); u.searchParams.set('access_token', token);
  try {
    const r = await fetch(u, { method });
    const j = await r.json().catch(() => ({}));
    const e = j.error;
    console.log(`${label}: HTTP ${r.status} ${e ? `erro code=${e.code} sub=${e.error_subcode ?? '-'} msg=${String(e.message).slice(0, 160)}` : JSON.stringify(j).slice(0, 160)}`);
    return r.ok && !e;
  } catch (e) { console.log(`${label}: falha de rede ${e.message}`); return false; }
}
if (!MEDIA_ID || !pageTok) { console.log('faltam dados'); process.exit(1); }
await t('ler com token de Página v26', `https://graph.facebook.com/v26.0/${MEDIA_ID}?fields=id,media_type`, 'GET', pageTok);
if (META_SHORT_TOKEN) await t('ler com token de usuário v26', `https://graph.facebook.com/v26.0/${MEDIA_ID}?fields=id,media_type`, 'GET', META_SHORT_TOKEN);
if (await t('apagar com token de Página v26', `https://graph.facebook.com/v26.0/${MEDIA_ID}`, 'DELETE', pageTok)) process.exit(0);
if (META_SHORT_TOKEN) await t('apagar com token de usuário v26', `https://graph.facebook.com/v26.0/${MEDIA_ID}`, 'DELETE', META_SHORT_TOKEN);
