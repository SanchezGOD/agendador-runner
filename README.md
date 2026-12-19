# agendador-runner

Robô (público, sem nenhum conteúdo de cliente) que publica posts agendados no Facebook e no Instagram.
Os posts, legendas e arquivos ficam no repositório privado `agendador-posts`.
Segredos ficam em Settings > Secrets and variables > Actions: `DATA_PAT`, `META_APP_ID`, `META_APP_SECRET`,
`META_SHORT_TOKEN` (temporário) e `META_PAGE_TOKENS` (criado pelo workflow `trocar-token`).

- `publicar`: roda a cada 5 minutos e publica o que estiver no horário.
- `trocar-token`: roda à mão para conectar clientes novos.
- `keepalive`: evita o GitHub desligar o agendamento por inatividade.

Teste local (Meta simulada): `node test/publish.test.mjs`
