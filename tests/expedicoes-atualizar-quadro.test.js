// Expedições: o botão Atualizar precisa renovar a cópia do quadro antes de
// recarregar. As sugestões da "Nova expedição" vêm dessa cópia, e sem isso uma
// task que acabou de entrar na sprint (caso real: JDCBBRB-518, 2026-12-02) não
// aparecia na busca até o cron das 8h.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'paginas', 'expedicoes.html'), 'utf8');

test('Atualizar chama POST /api/atualizar antes de recarregar as expedições', () => {
  const inicio = html.indexOf("acao === 'atualizar'");
  assert.ok(inicio >= 0, 'falta o tratamento do botão Atualizar');
  const trecho = html.slice(inicio, html.indexOf("acao === 'nova'", inicio));
  const posAtualizar = trecho.indexOf("chamar('POST', '/api/atualizar')");
  const posCarregar = trecho.indexOf('carregar(true)');
  assert.ok(posAtualizar >= 0, 'o Atualizar não renova a cópia do quadro');
  assert.ok(posCarregar > posAtualizar, 'a cópia do quadro tem de ser renovada antes de recarregar');
  assert.match(trecho, /\/api\/atualizar'\)\.catch\(/, 'falha ao renovar o quadro não pode travar o botão');
  assert.match(trecho, /estado\.opcoes = null/, 'as sugestões precisam ser relidas depois');
});
