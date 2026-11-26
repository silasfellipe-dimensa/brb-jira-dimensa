const { createClient } = require('@supabase/supabase-js');
const { criarFetchComNovaTentativa } = require('./supabaseFetch');
const { deLinha } = require('./demandas');
const { ITENS_PADRAO, deLinhaExpedicao } = require('./expedicoes');
const { deLinhaAcs, MAX_SOLICITACOES } = require('./acs');
const { CHAVE_META, novoPedido, conferirPedido } = require('./senha');
const { deLinhaEvidencia } = require('./evidencias');

// Dois clientes, de proposito:
//
// - authClient usa a chave publica (anon/publishable). Serve so para
//   cadastro e login, que sao endpoints de autenticacao - nao dao acesso
//   a dado nenhum por si so.
//
// - dbClient usa a service_role, que ignora RLS. E a unica forma de tocar
//   na tabela snapshot, que agora nega tudo para a chave publica. Essa
//   chave NUNCA pode ir para o navegador nem para o repositorio.
// Os dois usam um fetch que repete o pedido quando o Supabase recusa por
// diferença de relógio dele ("JWT issued at future") - ver supabaseFetch.js.
const fetchSupabase = criarFetchComNovaTentativa();
const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, { global: { fetch: fetchSupabase } });

// Criado sob demanda, nao na importacao: se a chave ainda nao estiver
// configurada, so as rotas de dados falham (com mensagem clara), em vez
// de derrubar a aplicacao inteira - inclusive a tela de login.
let _dbClient = null;
function db() {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY não configurada no ambiente.');
  }
  if (!_dbClient) {
    _dbClient = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: fetchSupabase } }
    );
  }
  return _dbClient;
}

/** Cria a conta no Supabase. Ele mesmo dispara o e-mail de confirmacao.
 *
 * O emailRedirectTo e passado explicitamente para o link do e-mail nao
 * depender do "Site URL" configurado no painel do Supabase - que e o que
 * fazia o link cair em localhost. A URL usada aqui precisa estar na lista
 * de Redirect URLs do projeto no Supabase. */
async function cadastrar(email, senha) {
  const destino = (process.env.APP_URL || '').replace(/\/$/, '');
  const opcoes = destino ? { emailRedirectTo: `${destino}/login.html?confirmado=1` } : undefined;

  const { data, error } = await authClient.auth.signUp({
    email,
    password: senha,
    options: opcoes
  });
  if (error) {
    console.error('[supabase] falha no cadastro:', error.message || error);
    throw new Error(traduzErro(error));
  }
  return data;
}

/** Confirma email+senha. Falha se a conta ainda nao foi confirmada por email. */
async function entrar(email, senha) {
  const { data, error } = await authClient.auth.signInWithPassword({ email, password: senha });
  if (error) {
    console.error('[supabase] falha no login:', error.message || error);
    throw new Error(traduzErro(error));
  }
  return data.user;
}

function traduzErro(error) {
  const msg = error.message || '';
  if (msg.includes('Email not confirmed')) {
    return 'Você ainda não confirmou seu cadastro. Verifique o link enviado por e-mail.';
  }
  if (msg.includes('Invalid login credentials')) {
    return 'E-mail ou senha incorretos.';
  }
  if (msg.includes('Password should be at least') || msg.includes('Password is known to be weak')) {
    return 'Essa senha é muito fraca ou curta. Escolha outra, com pelo menos 8 caracteres.';
  }
  // "User already registered" cai de proposito na mensagem generica abaixo:
  // dizer que a conta existe deixaria qualquer um descobrir quais e-mails
  // estao cadastrados so tentando cadastrar de novo.
  return 'Não foi possível concluir sua solicitação. Tente novamente em instantes.';
}

/** Le o snapshot mais recente gravado na tabela public.snapshot. */
async function lerSnapshot() {
  try {
    const { data, error } = await db().from('snapshot').select('dados').eq('id', 1).single();
    if (error) throw new Error(error.message);
    return data.dados;
  } catch (erro) {
    console.error('[supabase] falha ao ler snapshot:', erro.message);
    return { vazio: true, erro: 'Não foi possível ler os dados agora.', colunas: [], pessoas: {} };
  }
}

/** Sobrescreve a unica linha da tabela public.snapshot com o board novo. */
async function gravarSnapshot(dados) {
  const { error } = await db()
    .from('snapshot')
    .update({ dados, atualizado_em: new Date().toISOString() })
    .eq('id', 1);
  if (error) throw new Error('Falha ao gravar snapshot: ' + error.message);
}

/** Grava a foto do dia na tabela historico.
 *
 * Uma linha por dia, sobrescrita se o mesmo dia carregar de novo - a ultima
 * carga do dia e a que vale. E o que permite CFD, burndown e tendencia, que a
 * tabela `snapshot` (linha unica, sobrescrita) nunca poderia sustentar.
 *
 * Falha aqui NAO derruba a atualizacao do board: o historico e acessorio, o
 * snapshot e o que a tela precisa. Por isso o erro e registrado e engolido. */
async function gravarHistorico(resumo) {
  const dia = new Date().toISOString().slice(0, 10);
  try {
    const { error } = await db()
      .from('historico')
      .upsert({ dia, dados: resumo, gravado_em: new Date().toISOString() }, { onConflict: 'dia' });
    if (error) throw new Error(error.message);
    return true;
  } catch (erro) {
    console.error('[supabase] falha ao gravar historico (board segue normal):', erro.message);
    return false;
  }
}

/** Le os ultimos N dias de historico, do mais antigo para o mais novo. */
async function lerHistorico(limiteDias = 60) {
  try {
    const { data, error } = await db()
      .from('historico')
      .select('dia,dados')
      .order('dia', { ascending: false })
      .limit(limiteDias);
    if (error) throw new Error(error.message);
    return (data || []).reverse();
  } catch (erro) {
    console.error('[supabase] falha ao ler historico:', erro.message);
    return [];
  }
}

async function gravarEntregas(entregas) {
  if (!Array.isArray(entregas) || !entregas.length) return true;
  try {
    const unicas = new Map();
    for (const entrega of entregas) {
      const id = `${entrega.chave}:${entrega.sprintConclusaoId || entrega.sprintConclusao || 'sem-sprint'}`;
      unicas.set(id, { ...entrega, id });
    }
    const linhas = Array.from(unicas.values()).map((entrega) => ({
      id: entrega.id,
      chave: entrega.chave,
      conclusao_em: entrega.resolvidoEm || null,
      sprint_conclusao: entrega.sprintConclusao || null,
      sprint_conclusao_id: entrega.sprintConclusaoId || null,
      sprint_origem: entrega.sprintOrigem || null,
      sprint_origem_id: entrega.sprintOrigemId || null,
      dados: entrega,
      atualizado_em: new Date().toISOString()
    }));
    const { error } = await db().from('entregas').upsert(linhas, { onConflict: 'id' });
    if (error) throw new Error(error.message);
    return true;
  } catch (erro) {
    console.error('[supabase] falha ao gravar entregas (board segue normal):', erro.message);
    return false;
  }
}

async function lerEntregas({ sprint, mes, inicio, fim } = {}) {
  try {
    let consulta = db().from('entregas').select('dados,conclusao_em,sprint_conclusao,sprint_origem')
      .order('conclusao_em', { ascending: false }).limit(10000);
    if (sprint) consulta = consulta.eq('sprint_conclusao', sprint);
    if (inicio) consulta = consulta.gte('conclusao_em', inicio);
    if (fim) consulta = consulta.lt('conclusao_em', fim);
    const { data, error } = await consulta;
    if (error) throw new Error(error.message);
    let entregas = (data || []).map((linha) => linha.dados);
    if (mes) {
      entregas = entregas.filter((e) => e.resolvidoEm && e.resolvidoEm.slice(0, 7) === mes);
    }
    return entregas;
  } catch (erro) {
    console.error('[supabase] falha ao ler entregas:', erro.message);
    return [];
  }
}

async function listarSprintsEntregas() {
  try {
    const { data, error } = await db().from('entregas')
      .select('sprint_conclusao,sprint_conclusao_id,conclusao_em')
      .not('sprint_conclusao', 'is', null)
      .order('conclusao_em', { ascending: false }).limit(10000);
    if (error) throw new Error(error.message);
    const unicas = new Map();
    for (const linha of data || []) {
      if (!unicas.has(linha.sprint_conclusao)) {
        unicas.set(linha.sprint_conclusao, {
          nome: linha.sprint_conclusao,
          id: linha.sprint_conclusao_id,
          ultimaEntrega: linha.conclusao_em
        });
      }
    }
    return Array.from(unicas.values());
  } catch (erro) {
    console.error('[supabase] falha ao listar sprints de entregas:', erro.message);
    return [];
  }
}

async function listarMesesEntregas() {
  try {
    const { data, error } = await db().from('entregas')
      .select('conclusao_em').not('conclusao_em', 'is', null)
      .order('conclusao_em', { ascending: false }).limit(10000);
    if (error) throw new Error(error.message);
    return Array.from(new Set((data || []).map((linha) => linha.conclusao_em.slice(0, 7))));
  } catch (erro) {
    console.error('[supabase] falha ao listar meses de entregas:', erro.message);
    return [];
  }
}

async function limparEntregas() {
  try {
    // Delete "tudo" via um filtro sempre verdadeiro - a tabela nao tem uma
    // rota de "truncate" direta pelo client. Necessario ao trocar o modelo
    // de granularidade (de "por task" para "por epico/task avulsa"), senao
    // as linhas antigas ficam orfas (chave antiga nunca mais bate) e inflam
    // a contagem do histórico.
    const { error } = await db().from('entregas').delete().not('id', 'is', null);
    if (error) throw new Error(error.message);
    return true;
  } catch (erro) {
    console.error('[supabase] falha ao limpar entregas:', erro.message);
    return false;
  }
}

// Planejamento: uma linha por grupo (epico/task avulsa) e sprint de ORIGEM -
// entregue ou nao. Diferente de entregas, guarda tambem quem ainda esta em
// aberto, para o card "Planejado x Entregue" responder o que ficou pra tras.
async function gravarPlanejamento(planejamento) {
  if (!Array.isArray(planejamento) || !planejamento.length) return true;
  try {
    const unicas = new Map();
    for (const item of planejamento) {
      const id = `${item.chave}:${item.sprintOrigemId || item.sprintOrigem || 'sem-sprint'}`;
      unicas.set(id, { ...item, id });
    }
    const linhas = Array.from(unicas.values()).map((item) => ({
      id: item.id,
      chave: item.chave,
      tipo: item.tipo,
      sprint_origem: item.sprintOrigem || null,
      sprint_origem_id: item.sprintOrigemId || null,
      entregue: !!item.entregue,
      sprint_conclusao: item.sprintConclusao || null,
      sprint_conclusao_id: item.sprintConclusaoId || null,
      conclusao_em: item.resolvidoEm || null,
      total: item.total || 0,
      concluidas: item.concluidas || 0,
      dados: item,
      atualizado_em: new Date().toISOString()
    }));
    const { error } = await db().from('planejamento_sprints').upsert(linhas, { onConflict: 'id' });
    if (error) throw new Error(error.message);
    return true;
  } catch (erro) {
    console.error('[supabase] falha ao gravar planejamento (board segue normal):', erro.message);
    return false;
  }
}

async function limparPlanejamento() {
  try {
    const { error } = await db().from('planejamento_sprints').delete().not('id', 'is', null);
    if (error) throw new Error(error.message);
    return true;
  } catch (erro) {
    console.error('[supabase] falha ao limpar planejamento:', erro.message);
    return false;
  }
}

/** Numeros de "Planejado x Entregue" para UMA sprint (a de origem). */
async function lerPlanejamentoSprint(sprintOrigemId) {
  try {
    const { data, error } = await db().from('planejamento_sprints')
      .select('sprint_origem,sprint_origem_id,entregue,sprint_conclusao_id,conclusao_em')
      .eq('sprint_origem_id', sprintOrigemId).limit(10000);
    if (error) throw new Error(error.message);
    return resumirPlanejamento(data || [], sprintOrigemId);
  } catch (erro) {
    console.error('[supabase] falha ao ler planejamento da sprint:', erro.message);
    return null;
  }
}

/** Lista item a item (épico ou task avulsa) do "Planejado x Entregue" de UMA
 * sprint - o detalhe por trás dos 4 números do resumo. `dados` guarda o
 * objeto inteiro que `descreverGrupo` (jira.js) monta, então dá pra mostrar
 * chave, título, quantas subtarefas concluídas e quando saiu sem precisar
 * voltar no Jira. `situacao` replica exatamente o critério de
 * `resumirPlanejamento`, pra lista e resumo nunca contarem coisas diferentes. */
async function listarItensPlanejamento(sprintOrigemId) {
  try {
    const { data, error } = await db().from('planejamento_sprints')
      .select('chave,dados,entregue,sprint_conclusao_id')
      .eq('sprint_origem_id', sprintOrigemId).limit(10000);
    if (error) throw new Error(error.message);
    return classificarItensPlanejamento(data || [], sprintOrigemId);
  } catch (erro) {
    console.error('[supabase] falha ao listar itens do planejamento:', erro.message);
    return [];
  }
}

/** Pura: junta o objeto salvo em `dados` com a `situacao` calculada, mesmo
 * critério de resumirPlanejamento. Separada pra ser testável sem banco. */
function classificarItensPlanejamento(linhas, sprintOrigemId) {
  return linhas.map((linha) => ({
    ...linha.dados,
    situacao: !linha.entregue
      ? 'aberto'
      : (linha.sprint_conclusao_id === sprintOrigemId ? 'no-prazo' : 'atrasado')
  })).sort((a, b) => (a.titulo || '').localeCompare(b.titulo || ''));
}

/** Quantos itens de OUTRAS sprints (carry-over) foram entregues DURANTE a
 * sprint informada - o contraponto do "planejado": nao so "o que era pra
 * sair, saiu", mas tambem "quanto do que saiu veio de atraso anterior". */
async function lerCarryOverEntregue(sprintConclusaoId) {
  try {
    const { data, error } = await db().from('planejamento_sprints')
      .select('sprint_origem_id', { count: 'exact', head: false })
      .eq('sprint_conclusao_id', sprintConclusaoId).eq('entregue', true)
      .neq('sprint_origem_id', sprintConclusaoId).limit(10000);
    if (error) throw new Error(error.message);
    return (data || []).length;
  } catch (erro) {
    console.error('[supabase] falha ao ler carry-over de entregas:', erro.message);
    return 0;
  }
}

/** Item a item do carry-over: o que a lista de `listarItensPlanejamento`
 * nao mostra, porque filtra por sprint de ORIGEM - um item nascido em
 * Agosto e entregue em Setembro nunca aparece no detalhe de Setembro sem
 * isto. Confirmado com dados reais (sessao 2026-09-21): so 3 dos 10 itens
 * entregues em Setembro nasceram em Setembro; os outros 7 sao carry-over. */
async function listarItensCarryOver(sprintConclusaoId) {
  try {
    const { data, error } = await db().from('planejamento_sprints')
      .select('dados,sprint_origem')
      .eq('sprint_conclusao_id', sprintConclusaoId).eq('entregue', true)
      .neq('sprint_origem_id', sprintConclusaoId).limit(10000);
    if (error) throw new Error(error.message);
    return montarItensCarryOver(data || []);
  } catch (erro) {
    console.error('[supabase] falha ao listar itens de carry-over:', erro.message);
    return [];
  }
}

/** Pura: mesma transformação de montarItensCarryOver, separada pra ser
 * testável sem banco. */
function montarItensCarryOver(linhas) {
  return linhas
    .map((linha) => ({ ...linha.dados, situacao: 'carry-over', sprintOrigemDoItem: linha.sprint_origem }))
    .sort((a, b) => (a.titulo || '').localeCompare(b.titulo || ''));
}

/** Serie historica: um resumo por sprint de origem, mais antiga primeiro -
 * para o grafico comparar varias sprints. */
async function listarPlanejamentoPorSprint() {
  try {
    const { data, error } = await db().from('planejamento_sprints')
      .select('sprint_origem,sprint_origem_id,entregue,sprint_conclusao_id')
      .not('sprint_origem_id', 'is', null).limit(10000);
    if (error) throw new Error(error.message);
    const todasLinhas = data || [];
    const porSprint = new Map();
    for (const linha of todasLinhas) {
      if (!porSprint.has(linha.sprint_origem_id)) porSprint.set(linha.sprint_origem_id, []);
      porSprint.get(linha.sprint_origem_id).push(linha);
    }
    const resultado = [];
    for (const [sprintOrigemId, linhas] of porSprint) {
      const resumo = resumirPlanejamento(linhas, sprintOrigemId);
      resumo.carryOverEntregue = contarCarryOverPorSprint(todasLinhas, sprintOrigemId);
      resultado.push(resumo);
    }
    return resultado;
  } catch (erro) {
    console.error('[supabase] falha ao listar planejamento por sprint:', erro.message);
    return [];
  }
}

/** Pura: quantos itens de OUTRAS sprints de origem foram entregues DURANTE
 * a sprint informada. Mesmo critério de lerCarryOverEntregue, só que aqui
 * roda sobre o dataset inteiro já carregado (a série histórica busca todas
 * as sprints de uma vez, não faz sentido repetir a query por sprint). Sem
 * isso, o total "entregue" da série contava só quem nasceu ali - e sumia
 * o que a sprint recebeu de atraso anterior (bug real da sessão 2026-09-21:
 * setembro parecia ter entregue 3, e entregou 10). */
function contarCarryOverPorSprint(todasLinhas, sprintConclusaoId) {
  return todasLinhas.filter((linha) =>
    linha.entregue && linha.sprint_conclusao_id === sprintConclusaoId && linha.sprint_origem_id !== sprintConclusaoId
  ).length;
}

/** Reduz as linhas cruas de uma sprint de origem aos 4 numeros do card:
 * planejado, entregue no prazo (mesma sprint), entregue atrasado (sprint
 * de conclusao diferente da de origem) e ainda nao entregue. Pura, de
 * proposito - testavel sem tocar no banco. */
function resumirPlanejamento(linhas, sprintOrigemId) {
  const nome = linhas.length ? linhas[0].sprint_origem : null;
  let entregueNoPrazo = 0;
  let entregueAtrasado = 0;
  let naoEntregue = 0;
  for (const linha of linhas) {
    if (!linha.entregue) { naoEntregue++; continue; }
    if (linha.sprint_conclusao_id === sprintOrigemId) entregueNoPrazo++;
    else entregueAtrasado++;
  }
  return {
    sprintOrigemId,
    sprintOrigem: nome,
    planejado: linhas.length,
    entregueNoPrazo,
    entregueAtrasado,
    naoEntregue,
    porSemana: porSemanaPlanejamento(linhas, sprintOrigemId)
  };
}

/** Quebra semanal do que foi entregue dentro da sprint de origem, separando
 * no prazo de atrasado - complemento do "Planejado x Entregue" (que só olha
 * a sprint inteira) para responder "em que semana isso saiu", igual ao card
 * "Entregas por semana" já faz para o total do sprint. Mesmo corte de
 * semana (segunda a domingo) usado em toda a vazão, para os eixos baterem. */
function porSemanaPlanejamento(linhas, sprintOrigemId) {
  const porSemana = new Map();
  for (const linha of linhas) {
    if (!linha.entregue || !linha.conclusao_em) continue;
    const d = new Date(linha.conclusao_em);
    const seg = new Date(d);
    seg.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    const chave = seg.toISOString().slice(0, 10);
    if (!porSemana.has(chave)) porSemana.set(chave, { semana: chave, noPrazo: 0, atrasado: 0 });
    const grupo = porSemana.get(chave);
    if (linha.sprint_conclusao_id === sprintOrigemId) grupo.noPrazo++;
    else grupo.atrasado++;
  }
  return Array.from(porSemana.values()).sort((a, b) => a.semana.localeCompare(b.semana));
}

/** Grava um evento de acesso (login ou cadastro). Best-effort: se a tabela
 * ainda não existe (script supabase-acessos.sql não rodou) ou o Supabase
 * falhar, loga e segue - login não pode depender disto pra funcionar. */
async function registrarAcesso(email, tipo) {
  // Quem chama ESPERA (await): na Vercel a função pode ser congelada assim que
  // a resposta sai, e uma gravação solta se perderia sem erro nenhum.
  try {
    // Minúsculo, para bater com a conferência da visita do dia.
    const { error } = await db().from('acessos').insert({ email: String(email || '').trim().toLowerCase(), tipo });
    if (error) throw new Error(error.message);
  } catch (erro) {
    console.error('[supabase] falha ao registrar acesso (login segue normal):', erro.message);
  }
}

/** Quem gravou o quê no Jira pela nossa tela (tabela jira_gravacoes,
 * supabase-jira-gravacoes.sql). Quem chama espera: na Vercel a função pode
 * ser congelada logo depois da resposta. Falha não desfaz a gravação no Jira
 * (que já aconteceu): devolve { ok: false, semTabela } para a tela avisar. */
async function registrarGravacaoJira({ email, issue, campo, anterior, novo }) {
  try {
    const { error } = await db().from('jira_gravacoes').insert({
      email: String(email || '').trim().toLowerCase(), issue, campo,
      valor_anterior: anterior === undefined ? null : anterior, valor_novo: novo === undefined ? null : novo
    });
    if (error) return { ok: false, semTabela: semTabelaExpedicoes(error), erro: error.message };
    return { ok: true };
  } catch (erro) {
    return { ok: false, semTabela: false, erro: erro.message };
  }
}

/** "Visita do dia": a primeira vez no dia (horário de Brasília) que alguém
 * usa o sistema, mesmo já logado. O login vale 7 dias, então só "login" no
 * histórico mostrava uma linha por semana de quem usa todo dia.
 *
 * No máximo uma linha por pessoa por dia: se já há QUALQUER registro dela
 * hoje (login ou visita), não grava. A memória abaixo evita ir ao banco a cada
 * tela aberta; ela é por instância do servidor, então a conferência no banco é
 * o que vale - duas instâncias ao mesmo tempo podem, raramente, gravar duas.
 * Falha só loga: nunca derruba a tela de ninguém. */
const visitasDoDia = new Map(); // email -> 'AAAA-MM-DD' já conferido nesta instância

async function registrarVisitaDoDia(email, hoje) {
  const chave = String(email || '').trim().toLowerCase();
  if (!chave || visitasDoDia.get(chave) === hoje) return;
  try {
    // Brasília não tem horário de verão: o dia começa às 00:00 -03:00.
    const { data, error } = await db().from('acessos')
      .select('id').eq('email', chave).gte('criado_em', `${hoje}T00:00:00-03:00`).limit(1);
    if (error) throw new Error(error.message);
    if (!data || !data.length) {
      const ins = await db().from('acessos').insert({ email: chave, tipo: 'visita' });
      if (ins.error) throw new Error(ins.error.message);
    }
    visitasDoDia.set(chave, hoje);
    if (visitasDoDia.size > 5000) visitasDoDia.clear();
  } catch (erro) {
    console.error('[supabase] falha ao registrar visita (tela segue normal):', erro.message);
  }
}

/** Login único (sso.js): queima o passe. true = primeiro uso, pode entrar.
 * false = já usado, tabela inexistente (supabase-sso.sql não rodou) ou banco
 * fora - em todos esses casos NÃO entra (falha fechada) e a pessoa cai no
 * login normal. De carona, apaga passes com mais de 1 dia (best-effort). */
async function queimarPasse(jti, sistema) {
  try {
    const { error } = await db().from('sso_passes_usados').insert({ jti, sistema });
    if (error) {
      if (error.code === '23505') console.warn('[sso] passe reaproveitado recusado');
      else console.error('[sso] falha ao registrar passe:', error.message);
      return false;
    }
    const ontem = new Date(Date.now() - 86400000).toISOString();
    await db().from('sso_passes_usados').delete().lt('usado_em', ontem);
    return true;
  } catch (erro) {
    console.error('[sso] falha ao registrar passe:', erro.message);
    return false;
  }
}

/** Histórico de acessos, mais recente primeiro - o que a página /admin
 * lista. */
async function listarAcessos(limite) {
  try {
    const { data, error } = await db().from('acessos')
      .select('email,tipo,criado_em')
      .order('criado_em', { ascending: false })
      .limit(limite || 200);
    if (error) throw new Error(error.message);
    return data || [];
  } catch (erro) {
    console.error('[supabase] falha ao listar acessos:', erro.message);
    return [];
  }
}

/** Quem está cadastrado, direto do Supabase Auth - não precisa de tabela
 * própria, o Auth já guarda isso. `admin.listUsers` exige a service_role,
 * por isso usa db() (nunca o authClient de chave pública). */
async function listarUsuarios() {
  try {
    const { data, error } = await db().auth.admin.listUsers({ perPage: 1000 });
    if (error) throw new Error(error.message);
    return montarListaUsuarios(data.users || []);
  } catch (erro) {
    console.error('[supabase] falha ao listar usuários:', erro.message);
    return [];
  }
}

/** Confirma o e-mail de alguém sem depender do link (que pode nunca chegar -
 * ver sessão 2026-09-24: rate limit do Supabase, filtro corporativo, etc).
 * Só quem já é admin chega aqui (rota protegida por exigirAdminApi). */
async function confirmarUsuarioManualmente(userId) {
  try {
    const { data, error } = await db().auth.admin.updateUserById(userId, { email_confirm: true });
    if (error) throw new Error(error.message);
    return { ok: true, email: data.user.email };
  } catch (erro) {
    console.error('[supabase] falha ao confirmar usuário manualmente:', erro.message);
    return { ok: false, erro: erro.message };
  }
}

/* ---- Link de senha (senha.js) ----
 * O pedido (hash do código + validade) fica nos metadados da própria conta
 * (app_metadata): só a service_role altera, e não precisa de tabela nova. */
async function lerUsuarioAuth(userId) {
  const { data, error } = await db().auth.admin.getUserById(userId);
  if (error) {
    if (error.status === 404 || /not found/i.test(error.message || '')) return null;
    throw new Error(error.message);
  }
  return (data && data.user) || null;
}

/** Admin gera o link. Devolve o código UMA vez (não fica guardado em claro).
 * Gerar de novo troca o pedido: o link anterior deixa de valer. */
async function gerarPedidoDeSenha(userId) {
  try {
    const usuario = await lerUsuarioAuth(userId);
    if (!usuario) return { ok: false, naoEncontrado: true };
    const pedido = novoPedido(new Date());
    const { error } = await db().auth.admin.updateUserById(userId, {
      app_metadata: { ...(usuario.app_metadata || {}), [CHAVE_META]: pedido.guardar }
    });
    if (error) throw new Error(error.message);
    return { ok: true, email: usuario.email, codigo: pedido.codigo, expira: pedido.guardar.expira, confirmado: !!usuario.email_confirmed_at };
  } catch (erro) {
    console.error('[supabase] falha ao gerar link de senha:', erro.message);
    return { ok: false };
  }
}

/** A pessoa usa o link: confere o código, grava a senha nova e apaga o pedido
 * (um uso só). Também confirma o e-mail: quem recebeu o link foi quem o admin
 * escolheu, por um canal em que sabe com quem fala - é uma prova de identidade
 * melhor que a do cadastro, em que qualquer um digita o e-mail de outra pessoa. */
async function trocarSenhaComCodigo(userId, codigo, senha) {
  try {
    const usuario = await lerUsuarioAuth(userId);
    const meta = (usuario && usuario.app_metadata) || {};
    const confere = usuario ? conferirPedido(meta[CHAVE_META], codigo, new Date()) : { ok: false, motivo: 'sem-pedido' };
    if (!confere.ok) return { ok: false, invalido: true, motivo: confere.motivo };
    const { error } = await db().auth.admin.updateUserById(userId, {
      password: senha,
      email_confirm: true,
      app_metadata: { ...meta, [CHAVE_META]: null }
    });
    if (error) {
      if (/password/i.test(error.message || '') && /weak|at least|should/i.test(error.message || '')) return { ok: false, senhaFraca: true };
      throw new Error(error.message);
    }
    return { ok: true, email: usuario.email };
  } catch (erro) {
    console.error('[supabase] falha ao trocar a senha pelo link:', erro.message);
    return { ok: false };
  }
}

/** Pura: mapeia os campos do Supabase Auth e ordena por último acesso, mais
 * recente primeiro. Quem nunca entrou (só cadastrado, sem login) fica no
 * fim - sem essa checagem explícita, data nula viraria "maior" numa
 * comparação ingenua e pularia pro topo por acidente. */
function montarListaUsuarios(users) {
  return users
    .map((u) => ({
      id: u.id,
      email: u.email,
      criadoEm: u.created_at,
      ultimoLogin: u.last_sign_in_at || null,
      confirmado: !!u.email_confirmed_at
    }))
    .sort((a, b) => {
      if (!a.ultimoLogin && !b.ultimoLogin) return new Date(b.criadoEm) - new Date(a.criadoEm);
      if (!a.ultimoLogin) return 1;
      if (!b.ultimoLogin) return -1;
      return new Date(b.ultimoLogin) - new Date(a.ultimoLogin);
    });
}

/* ---- Demandas e Pontos de Função (tabela demandas_pf) ----
 * Todas devolvem { ok, ... } em vez de lançar: a rota decide a mensagem e o
 * status, e o erro cru do Postgres fica só no log do servidor. Remover é
 * lógico (removido=true) - ponto "pago" é dado de cobrança, não se apaga. */
const COLUNAS_DEMANDA = 'id,mes,demanda_acs,artefato_jira,nome,pontos_total,em_analise,' +
  'pontos_documentacao,pontos_desenvolvimento,pontos_teste,pontos_implantacao,' +
  'inicio_atendimento,conclusao_prevista,previsao_expedicao,observacoes,atualizado_por,atualizado_em';

async function listarDemandas() {
  try {
    const { data, error } = await db().from('demandas_pf').select(COLUNAS_DEMANDA)
      .eq('removido', false).order('id', { ascending: true }).limit(2000);
    if (error) throw new Error(error.message);
    return { ok: true, demandas: (data || []).map(deLinha) };
  } catch (erro) {
    console.error('[supabase] falha ao listar demandas:', erro.message);
    return { ok: false };
  }
}

async function criarDemanda(email, mes) {
  try {
    const { data, error } = await db().from('demandas_pf')
      .insert({ mes, criado_por: email, atualizado_por: email })
      .select(COLUNAS_DEMANDA).single();
    if (error) throw new Error(error.message);
    return { ok: true, demanda: deLinha(data) };
  } catch (erro) {
    console.error('[supabase] falha ao criar demanda:', erro.message);
    return { ok: false };
  }
}

async function atualizarDemanda(id, registro, email) {
  try {
    const { data, error } = await db().from('demandas_pf')
      .update({ ...registro, atualizado_por: email, atualizado_em: new Date().toISOString() })
      .eq('id', id).eq('removido', false)
      .select(COLUNAS_DEMANDA).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return { ok: false, naoEncontrada: true };
    return { ok: true, demanda: deLinha(data) };
  } catch (erro) {
    console.error('[supabase] falha ao atualizar demanda:', erro.message);
    return { ok: false };
  }
}

async function removerDemanda(id, email) {
  try {
    const { data, error } = await db().from('demandas_pf')
      .update({ removido: true, atualizado_por: email, atualizado_em: new Date().toISOString() })
      .eq('id', id).eq('removido', false).select('id').maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return { ok: false, naoEncontrada: true };
    return { ok: true };
  } catch (erro) {
    console.error('[supabase] falha ao remover demanda:', erro.message);
    return { ok: false };
  }
}

/** Historico de alteracoes das demandas (tabela demandas_pf_historico, preenchida
 * por gatilho no banco - ver supabase-demandas-historico.sql). Mais recente
 * primeiro. `semTabela` avisa que o SQL ainda nao foi rodado. */
async function listarHistoricoDemandas({ demandaId, mes, limite } = {}) {
  try {
    let q = db().from('demandas_pf_historico')
      .select('id,demanda_id,mes,demanda_acs,nome,acao,campo,valor_anterior,valor_novo,usuario,quando')
      .order('quando', { ascending: false }).order('id', { ascending: false })
      .limit(Math.min(Math.max(Number(limite) || 300, 1), 1000));
    if (demandaId) q = q.eq('demanda_id', demandaId);
    if (mes) q = q.eq('mes', mes);
    const { data, error } = await q;
    if (error) {
      const semTabela = error.code === '42P01' || error.code === 'PGRST205' || /does not exist|schema cache/i.test(error.message);
      console.error('[supabase] falha ao listar historico de demandas:', error.message);
      return { ok: false, semTabela };
    }
    return {
      ok: true,
      eventos: (data || []).map((e) => ({
        id: e.id, demandaId: e.demanda_id, mes: e.mes, demandaAcs: e.demanda_acs || '', nome: e.nome || '',
        acao: e.acao, campo: e.campo, anterior: e.valor_anterior, novo: e.valor_novo,
        usuario: e.usuario || '', quando: e.quando
      }))
    };
  } catch (erro) {
    console.error('[supabase] falha ao listar historico de demandas:', erro.message);
    return { ok: false, semTabela: false };
  }
}

/* ---- Expedicoes (tabelas expedicoes e expedicao_itens) ----
 * Mesmo contrato das demandas: devolvem { ok, ... }, nunca lancam. A remocao
 * da expedicao e de itens avulsos e logica; o historico quem grava e o banco
 * (gatilhos em supabase-expedicoes.sql). */
const COLUNAS_EXPEDICAO_BASE = 'id,artefato_jira,nome,demanda_acs,data_expedicao,responsavel,atualizado_por,atualizado_em';
// campo PF (supabase-expedicoes-campos.sql): sem o SQL, tudo segue funcionando sem ele
const COLUNAS_EXPEDICAO_NOVAS = ['pontos_funcao'];
const COLUNAS_EXPEDICAO = COLUNAS_EXPEDICAO_BASE + ',' + COLUNAS_EXPEDICAO_NOVAS.join(',');
const semColunaNova = (error) => !!error && (error.code === '42703' || /pontos_funcao/i.test(error.message || ''));
const COLUNAS_ITEM_BASE = 'id,expedicao_id,bloco,texto,padrao,estado,justificativa,atualizado_por,atualizado_em';
const COLUNAS_ITEM = COLUNAS_ITEM_BASE + ',observacao,observacao_por,observacao_em';

function semTabelaExpedicoes(error) {
  return error && (error.code === '42P01' || error.code === 'PGRST205' || /does not exist|schema cache/i.test(error.message || ''));
}

async function itensDasExpedicoes(ids) {
  if (!ids.length) return [];
  const consulta = (colunas) => db().from('expedicao_itens').select(colunas)
    .in('expedicao_id', ids).eq('removido', false).order('id', { ascending: true }).limit(20000);
  let { data, error } = await consulta(COLUNAS_ITEM);
  // Código novo com o banco ainda sem as colunas de observação (SQL não rodado):
  // a lista continua funcionando, só sem observações.
  if (error && (error.code === '42703' || /observacao/i.test(error.message || ''))) {
    ({ data, error } = await consulta(COLUNAS_ITEM_BASE));
  }
  if (error) throw Object.assign(new Error(error.message), { semTabela: semTabelaExpedicoes(error) });
  return data || [];
}

async function listarExpedicoes() {
  try {
    const consulta = (colunas) => db().from('expedicoes').select(colunas)
      .eq('removido', false).order('data_expedicao', { ascending: true, nullsFirst: false })
      .order('id', { ascending: true }).limit(1000);
    let { data, error } = await consulta(COLUNAS_EXPEDICAO);
    if (semColunaNova(error)) ({ data, error } = await consulta(COLUNAS_EXPEDICAO_BASE));
    if (error) throw Object.assign(new Error(error.message), { semTabela: semTabelaExpedicoes(error) });
    const itens = await itensDasExpedicoes((data || []).map((l) => l.id));
    return { ok: true, expedicoes: (data || []).map((l) => deLinhaExpedicao(l, itens.filter((i) => i.expedicao_id === l.id))) };
  } catch (erro) {
    console.error('[supabase] falha ao listar expedicoes:', erro.message);
    return { ok: false, semTabela: !!erro.semTabela };
  }
}

/** So o que a sincronia de datas precisa: chave (Jira/ACS) e data de cada expedicao ativa. */
async function listarChavesExpedicoes() {
  try {
    const { data, error } = await db().from('expedicoes').select('id,artefato_jira,demanda_acs,data_expedicao')
      .eq('removido', false).limit(2000);
    if (error) throw new Error(error.message);
    return {
      ok: true,
      expedicoes: (data || []).map((l) => ({ id: l.id, artefatoJira: l.artefato_jira || '', demandaAcs: l.demanda_acs || '', dataExpedicao: l.data_expedicao || null }))
    };
  } catch (erro) {
    console.error('[supabase] falha ao listar chaves de expedicoes:', erro.message);
    return { ok: false };
  }
}

async function lerExpedicao(id) {
  const consulta = (colunas) => db().from('expedicoes').select(colunas).eq('id', id).eq('removido', false).maybeSingle();
  let { data, error } = await consulta(COLUNAS_EXPEDICAO);
  if (semColunaNova(error)) ({ data, error } = await consulta(COLUNAS_EXPEDICAO_BASE));
  if (error) throw new Error(error.message);
  if (!data) return null;
  return deLinhaExpedicao(data, await itensDasExpedicoes([id]));
}

async function criarExpedicao(email, registro) {
  let criada = null;
  try {
    const inserir = (reg) => db().from('expedicoes').insert({ ...reg, criado_por: email, atualizado_por: email }).select('id').single();
    let { data, error } = await inserir(registro);
    if (semColunaNova(error)) {
      // banco sem os campos extras: cria a expedição sem eles em vez de falhar
      const sem = { ...registro };
      COLUNAS_EXPEDICAO_NOVAS.forEach((c) => { delete sem[c]; });
      ({ data, error } = await inserir(sem));
    }
    if (error) throw new Error(error.message);
    criada = data.id;
    const itens = ITENS_PADRAO.map((i) => ({ expedicao_id: criada, bloco: i.bloco, texto: i.texto, padrao: true, atualizado_por: email }));
    const { error: erroItens } = await db().from('expedicao_itens').insert(itens);
    if (erroItens) throw new Error(erroItens.message);
    return { ok: true, expedicao: await lerExpedicao(criada) };
  } catch (erro) {
    console.error('[supabase] falha ao criar expedicao:', erro.message);
    // expedicao sem checklist nao serve: some da lista em vez de ficar pela metade
    if (criada) await db().from('expedicoes').update({ removido: true, atualizado_por: email }).eq('id', criada).then(() => {}, () => {});
    return { ok: false, semTabela: semTabelaExpedicoes(erro) };
  }
}

async function atualizarExpedicao(id, registro, email) {
  try {
    const { data, error } = await db().from('expedicoes')
      .update({ ...registro, atualizado_por: email, atualizado_em: new Date().toISOString() })
      .eq('id', id).eq('removido', false).select('id').maybeSingle();
    if (semColunaNova(error)) return { ok: false, semColuna: true };
    if (error) throw new Error(error.message);
    if (!data) return { ok: false, naoEncontrada: true };
    return { ok: true, expedicao: await lerExpedicao(id) };
  } catch (erro) {
    console.error('[supabase] falha ao atualizar expedicao:', erro.message);
    return { ok: false };
  }
}

// motivo_exclusao (supabase-expedicoes-exclusao.sql)
const semColunaMotivo = (error) => !!error && (error.code === '42703' || /motivo_exclusao/i.test(error.message || ''));

/** Exclusão lógica. `motivo` vazio só para expedição em branco (o servidor decide). */
async function removerExpedicao(id, email, motivo) {
  try {
    const mudar = { removido: true, atualizado_por: email, atualizado_em: new Date().toISOString() };
    if (motivo) mudar.motivo_exclusao = motivo;
    const { data, error } = await db().from('expedicoes')
      .update(mudar).eq('id', id).eq('removido', false).select('id').maybeSingle();
    if (motivo && semColunaMotivo(error)) return { ok: false, semColunaMotivo: true };
    if (error) throw new Error(error.message);
    if (!data) return { ok: false, naoEncontrada: true };
    return { ok: true };
  } catch (erro) {
    console.error('[supabase] falha ao remover expedicao:', erro.message);
    return { ok: false };
  }
}

/** Só a quantidade de excluídas (vai no rótulo do filtro "Excluídas (n)"). */
async function contarExpedicoesExcluidas() {
  try {
    const { count, error } = await db().from('expedicoes').select('id', { count: 'exact', head: true }).eq('removido', true);
    if (error) throw new Error(error.message);
    return count || 0;
  } catch (erro) {
    console.error('[supabase] falha ao contar expedicoes excluidas:', erro.message);
    return null;
  }
}

/** As excluídas, mais recentes primeiro. Quem/quando = a última alteração
 * (é a exclusão: depois dela nada mais muda a expedição). Sem o SQL do
 * motivo, vêm sem ele. */
async function listarExpedicoesExcluidas() {
  try {
    const base = 'id,artefato_jira,nome,demanda_acs,data_expedicao,atualizado_por,atualizado_em';
    const consulta = (colunas) => db().from('expedicoes').select(colunas).eq('removido', true)
      .order('atualizado_em', { ascending: false }).limit(500);
    let { data, error } = await consulta(base + ',motivo_exclusao');
    if (semColunaMotivo(error)) ({ data, error } = await consulta(base));
    if (error) throw new Error(error.message);
    return {
      ok: true,
      expedicoes: (data || []).map((l) => ({
        id: l.id, artefatoJira: l.artefato_jira || '', nome: l.nome || '', demandaAcs: l.demanda_acs || '',
        dataExpedicao: l.data_expedicao || null, excluidaPor: l.atualizado_por || '', excluidaEm: l.atualizado_em || null,
        motivo: l.motivo_exclusao || ''
      }))
    };
  } catch (erro) {
    console.error('[supabase] falha ao listar expedicoes excluidas:', erro.message);
    return { ok: false };
  }
}

/** Volta a excluída para a lista. O motivo sai da expedição (fica no histórico). */
async function restaurarExpedicao(id, email) {
  try {
    const mudar = { removido: false, atualizado_por: email, atualizado_em: new Date().toISOString() };
    const tentar = (m) => db().from('expedicoes').update(m).eq('id', id).eq('removido', true).select('id').maybeSingle();
    let { data, error } = await tentar({ ...mudar, motivo_exclusao: null });
    if (semColunaMotivo(error)) ({ data, error } = await tentar(mudar));
    if (error) throw new Error(error.message);
    if (!data) return { ok: false, naoEncontrada: true };
    return { ok: true, expedicao: await lerExpedicao(id) };
  } catch (erro) {
    console.error('[supabase] falha ao restaurar expedicao:', erro.message);
    return { ok: false };
  }
}

async function criarItemExpedicao(expedicaoId, bloco, texto, email) {
  try {
    const existe = await lerExpedicao(expedicaoId);
    if (!existe) return { ok: false, naoEncontrada: true };
    const { error } = await db().from('expedicao_itens')
      .insert({ expedicao_id: expedicaoId, bloco, texto, padrao: false, atualizado_por: email });
    if (error) throw new Error(error.message);
    return { ok: true, expedicao: await lerExpedicao(expedicaoId) };
  } catch (erro) {
    console.error('[supabase] falha ao criar item de expedicao:', erro.message);
    return { ok: false };
  }
}

async function atualizarItemExpedicao(expedicaoId, itemId, estado, justificativa, email) {
  try {
    const { data, error } = await db().from('expedicao_itens')
      .update({ estado, justificativa, atualizado_por: email, atualizado_em: new Date().toISOString() })
      .eq('id', itemId).eq('expedicao_id', expedicaoId).eq('removido', false).select('id').maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return { ok: false, naoEncontrada: true };
    return { ok: true, expedicao: await lerExpedicao(expedicaoId) };
  } catch (erro) {
    console.error('[supabase] falha ao atualizar item de expedicao:', erro.message);
    return { ok: false };
  }
}

/** Observação do item (texto livre, opcional, vazio apaga). Guarda quem e quando. */
async function atualizarObservacaoItem(expedicaoId, itemId, observacao, email) {
  try {
    const { data, error } = await db().from('expedicao_itens')
      .update({ observacao, observacao_por: email, observacao_em: new Date().toISOString() })
      .eq('id', itemId).eq('expedicao_id', expedicaoId).eq('removido', false).select('id').maybeSingle();
    if (error) {
      const semColuna = error.code === '42703' || /observacao/i.test(error.message || '');
      if (semColuna) return { ok: false, semColuna: true };
      throw new Error(error.message);
    }
    if (!data) return { ok: false, naoEncontrada: true };
    return { ok: true, expedicao: await lerExpedicao(expedicaoId) };
  } catch (erro) {
    console.error('[supabase] falha ao salvar observacao de item de expedicao:', erro.message);
    return { ok: false };
  }
}

/** So item avulso sai. Os padrao ficam: o caminho para dispensar um deles e
 * marcar "nao aplicavel" com o motivo. */
async function removerItemExpedicao(expedicaoId, itemId, email) {
  try {
    const { data: item, error: erroLeitura } = await db().from('expedicao_itens').select('id,padrao')
      .eq('id', itemId).eq('expedicao_id', expedicaoId).eq('removido', false).maybeSingle();
    if (erroLeitura) throw new Error(erroLeitura.message);
    if (!item) return { ok: false, naoEncontrada: true };
    if (item.padrao) return { ok: false, padrao: true };
    const { error } = await db().from('expedicao_itens')
      .update({ removido: true, atualizado_por: email, atualizado_em: new Date().toISOString() })
      .eq('id', itemId).eq('padrao', false);
    if (error) throw new Error(error.message);
    return { ok: true, expedicao: await lerExpedicao(expedicaoId) };
  } catch (erro) {
    console.error('[supabase] falha ao remover item de expedicao:', erro.message);
    return { ok: false };
  }
}

/* ---- Demandas do ACS (tabelas acs_*, supabase-acs.sql) ----
 * Mesmo contrato das demais: devolvem { ok, ... }, nunca lançam, e o erro cru
 * do Postgres fica só no log. semTabela = o script SQL ainda não foi rodado. */
const COLUNAS_ACS = 'numero,sistema,status_codigo,status,resumo,gestor,data_solicitacao,previsao_inicio,' +
  'previsao_termino,data_implantacao,status_desde,primeira_coleta';
// Fases, PF e coordenação (supabase-acs-fases.sql). Enquanto o script não for
// rodado, as colunas não existem: a tela e a carga seguem só com o básico.
const COLUNAS_DETALHE_ACS = ['fases', 'metricas', 'coordenacao', 'detalhe_em', 'responsavel_tecnico'];
// Responsável técnico do ACS (supabase-acs-responsavel.sql): mesma tolerância -
// sem a coluna, fases e PF continuam valendo.
const COLUNA_RESP_TECNICO = 'responsavel_tecnico';
const semResp = (lista) => lista.filter((c) => c !== COLUNA_RESP_TECNICO);

function falhaAcs(contexto, erro) {
  console.error(`[supabase] falha ao ${contexto}:`, erro.message);
  return { ok: false, semTabela: !!erro.semTabela };
}
function erroAcs(error) {
  return Object.assign(new Error(error.message), { semTabela: !!semTabelaExpedicoes(error) });
}
/** A coluna pedida não existe (o script de fases ainda não foi rodado). */
function semColunaDetalhe(error) {
  return !!error && (error.code === '42703' || error.code === 'PGRST204' ||
    /column .* does not exist|could not find the '.*' column/i.test(error.message || ''));
}

async function listarSolicitacoesAcs() {
  try {
    const consultar = (colunas) => db().from('acs_solicitacoes').select(colunas)
      .eq('em_andamento', true).order('numero', { ascending: false }).limit(MAX_SOLICITACOES);
    let { data, error } = await consultar(`${COLUNAS_ACS},${COLUNAS_DETALHE_ACS.join(',')}`);
    if (semColunaDetalhe(error)) ({ data, error } = await consultar(`${COLUNAS_ACS},${semResp(COLUNAS_DETALHE_ACS).join(',')}`));
    if (semColunaDetalhe(error)) ({ data, error } = await consultar(COLUNAS_ACS));
    if (error) throw erroAcs(error);
    const linhas = data || [];
    // Responsável escolhido pela equipe: tabela à parte (a carga do coletor
    // nunca o apaga). Sem a tabela ainda, a lista vem sem ele.
    const resp = await db().from('acs_responsaveis').select('numero,responsavel,definido_por,definido_em').limit(MAX_SOLICITACOES * 2);
    if (resp.error && !semTabelaExpedicoes(resp.error)) throw erroAcs(resp.error);
    const porNumero = new Map((resp.data || []).map((r) => [Number(r.numero), r]));
    return {
      ok: true,
      solicitacoes: linhas.map((l) => {
        const r = porNumero.get(Number(l.numero));
        return deLinhaAcs(r ? { ...l, responsavel: r.responsavel, responsavel_por: r.definido_por, responsavel_em: r.definido_em } : l);
      })
    };
  } catch (erro) {
    return falhaAcs('listar solicitações do ACS', erro);
  }
}

/** O que a tela e o coletor precisam saber da coleta: a última que deu certo,
 * a última tentativa (certa ou não) e se há pedido do botão Atualizar. */
async function lerEstadoColetaAcs() {
  try {
    const [ultima, ultimaOk, pedido] = await Promise.all([
      db().from('acs_coletas').select('quando,ok,quantidade,erro').order('quando', { ascending: false }).limit(1),
      db().from('acs_coletas').select('quando,quantidade').eq('ok', true).order('quando', { ascending: false }).limit(1),
      db().from('acs_pedidos').select('pedido_por,pedido_em').is('atendido_em', null).order('pedido_em', { ascending: true }).limit(1)
    ]);
    for (const r of [ultima, ultimaOk, pedido]) if (r.error) throw erroAcs(r.error);
    const u = (ultima.data || [])[0] || null;
    const o = (ultimaOk.data || [])[0] || null;
    const p = (pedido.data || [])[0] || null;
    return {
      ok: true,
      ultimaOk: o ? o.quando : null,
      ultimaFalha: u && !u.ok ? { quando: u.quando, erro: u.erro || '' } : null,
      pedido: p ? { pedidoPor: p.pedido_por, pedidoEm: p.pedido_em } : null
    };
  } catch (erro) {
    return falhaAcs('ler o estado da coleta do ACS', erro);
  }
}

async function fecharPedidosAcs(agora) {
  const { error } = await db().from('acs_pedidos').update({ atendido_em: agora }).is('atendido_em', null);
  if (error) console.error('[supabase] falha ao fechar pedidos de atualização do ACS:', error.message);
}

/** Grava a lista que o coletor mandou. Quem não veio nesta lista deixa de
 * estar "em andamento" (a linha fica, para o histórico). O histórico de status
 * é gravado pelo gatilho do banco. */
async function gravarCargaAcs(linhas) {
  try {
    const agora = new Date().toISOString();
    const upsert = (lista) => (lista.length
      ? db().from('acs_solicitacoes').upsert(lista, { onConflict: 'numero' })
      : Promise.resolve({ error: null }));
    const base = (l) => {
      const r = { ...l, em_andamento: true, ultima_coleta: agora };
      for (const c of COLUNAS_DETALHE_ACS) delete r[c];
      return r;
    };
    // Duas levas: quem veio com detalhe grava o detalhe; quem veio sem (o
    // coletor não conseguiu buscar) grava só o básico e MANTÉM o detalhe da
    // coleta anterior - num upsert único, a coluna ausente viraria null.
    const comDetalhe = linhas.filter((l) => Array.isArray(l.fases));
    const semDetalhe = linhas.filter((l) => !Array.isArray(l.fases)).map(base);
    let gravar = await upsert(comDetalhe.map((l) => ({ ...l, em_andamento: true, ultima_coleta: agora, detalhe_em: agora })));
    if (semColunaDetalhe(gravar.error)) {
      console.warn('[supabase] coluna responsavel_tecnico ainda não existe (falta supabase-acs-responsavel.sql)');
      gravar = await upsert(comDetalhe.map((l) => { const r = { ...l, em_andamento: true, ultima_coleta: agora, detalhe_em: agora }; delete r[COLUNA_RESP_TECNICO]; return r; }));
    }
    if (semColunaDetalhe(gravar.error)) {
      console.warn('[supabase] colunas de fases/PF do ACS ainda não existem (falta supabase-acs-fases.sql); gravando só o básico');
      gravar = await upsert(comDetalhe.map(base));
    }
    if (gravar.error) throw erroAcs(gravar.error);
    gravar = await upsert(semDetalhe);
    if (gravar.error) throw erroAcs(gravar.error);
    const sairam = await db().from('acs_solicitacoes')
      .update({ em_andamento: false }).eq('em_andamento', true).lt('ultima_coleta', agora);
    if (sairam.error) throw erroAcs(sairam.error);
    const coleta = await db().from('acs_coletas').insert({ quando: agora, ok: true, quantidade: linhas.length });
    if (coleta.error) throw erroAcs(coleta.error);
    await fecharPedidosAcs(agora);
    return { ok: true, quantidade: linhas.length };
  } catch (erro) {
    return falhaAcs('gravar a carga do ACS', erro);
  }
}

/** Extras da carga (base da tela Produção PF): implantadas, sustentação e
 * contrato. Cada parte grava sozinha; falha numa (ou tabela ainda não criada -
 * supabase-acs-producao.sql) fica no log e não derruba as outras nem a carga.
 * `emAndamento` = números da lista principal, que não são sobrescritos aqui. */
async function gravarExtrasAcs(extras, emAndamento) {
  const agora = new Date().toISOString();
  const feito = {};
  const tentar = async (nome, fn) => {
    try { feito[nome] = await fn(); } catch (erro) {
      feito[nome] = false;
      console.error(`[supabase] falha ao gravar ${nome} do ACS:`, erro.message);
    }
  };
  if (extras.implantadas && extras.implantadas.linhas.length) {
    await tentar('implantadas', async () => {
      const lista = extras.implantadas.linhas.filter((l) => !emAndamento.has(l.numero)).map((l) => {
        // Só o que a rota de implantadas traz: gestor e previsões ficam como estavam.
        const r = {
          numero: l.numero, sistema: l.sistema, status_codigo: l.status_codigo, status: l.status, resumo: l.resumo,
          data_solicitacao: l.data_solicitacao, data_implantacao: l.data_implantacao, em_andamento: false
        };
        if (Array.isArray(l.fases)) Object.assign(r, { fases: l.fases, metricas: l.metricas, coordenacao: l.coordenacao, detalhe_em: agora });
        return r;
      });
      for (const grupo of [lista.filter((r) => r.fases), lista.filter((r) => !r.fases)]) {
        if (!grupo.length) continue;
        const { error } = await db().from('acs_solicitacoes').upsert(grupo, { onConflict: 'numero' });
        if (error) throw erroAcs(error);
      }
      return lista.length;
    });
  }
  if (extras.sustentacoes && extras.sustentacoes.linhas.length) {
    await tentar('sustentacoes', async () => {
      const lista = extras.sustentacoes.linhas.map((l) => ({ ...l, ultima_coleta: agora }));
      const { error } = await db().from('acs_sustentacoes').upsert(lista, { onConflict: 'numero' });
      if (error) throw erroAcs(error);
      return lista.length;
    });
  }
  if (extras.contrato) {
    await tentar('contrato', async () => {
      const c = extras.contrato;
      const { error } = await db().from('acs_contratos').upsert({
        sq: c.sq, codigo: c.codigo, nome: c.nome, pesos: c.pesos, indicadores: c.indicadores, atualizado_em: agora
      }, { onConflict: 'sq' });
      if (error) throw erroAcs(error);
      return 1;
    });
  }
  return feito;
}

/** O que a tela Produção PF precisa: demandas com fases (em andamento e
 * implantadas), chamados de sustentação finalizados no último ano e o
 * contrato atualizado mais recentemente. */
async function lerProducaoAcs() {
  try {
    const desde = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
    const [sols, sust, contr] = await Promise.all([
      db().from('acs_solicitacoes').select('numero,resumo,fases,metricas').not('fases', 'is', null).limit(MAX_SOLICITACOES * 2),
      db().from('acs_sustentacoes').select('numero,situacao,finalizacao,quantidade,indicador,contrato').gte('finalizacao', desde).limit(20000),
      db().from('acs_contratos').select('sq,codigo,nome,pesos,indicadores,atualizado_em').order('atualizado_em', { ascending: false }).limit(1)
    ]);
    for (const r of [sols, sust, contr]) if (r.error) throw erroAcs(r.error);
    const c = (contr.data || [])[0] || null;
    return {
      ok: true,
      solicitacoes: sols.data || [],
      // numeric volta como texto em alguns casos: quantidade vira número aqui
      sustentacoes: (sust.data || []).map((s) => ({ ...s, quantidade: s.quantidade === null ? null : Number(s.quantidade) })),
      contrato: c ? { sq: c.sq, codigo: c.codigo, nome: c.nome, pesos: c.pesos, indicadores: c.indicadores || [], atualizadoEm: c.atualizado_em } : null
    };
  } catch (erro) {
    return falhaAcs('ler a produção do ACS', erro);
  }
}

/** Responsável que a equipe escolheu para a demanda. Vazio = tirar. Fica numa
 * tabela à parte para a carga do coletor nunca sobrescrever. */
async function definirResponsavelAcs(numero, responsavel, email) {
  try {
    const existe = await db().from('acs_solicitacoes').select('numero').eq('numero', numero).limit(1);
    if (existe.error) throw erroAcs(existe.error);
    if (!existe.data || !existe.data.length) return { ok: false, naoEncontrada: true };
    const quem = String(email || '').trim().toLowerCase();
    const r = responsavel
      ? await db().from('acs_responsaveis').upsert({ numero, responsavel, definido_por: quem, definido_em: new Date().toISOString() }, { onConflict: 'numero' })
      : await db().from('acs_responsaveis').delete().eq('numero', numero);
    if (r.error) throw erroAcs(r.error);
    return { ok: true };
  } catch (erro) {
    return falhaAcs('definir o responsável da demanda do ACS', erro);
  }
}

/** Coleta que não deu certo (ACS fora do ar, login recusado, lista inválida).
 * O pedido do botão Atualizar também se fecha: a tela mostra a falha, e quem
 * quiser pede de novo - senão o coletor ficaria tentando sem parar. */
async function registrarFalhaColetaAcs(motivo) {
  try {
    const agora = new Date().toISOString();
    const { error } = await db().from('acs_coletas').insert({ quando: agora, ok: false, erro: motivo });
    if (error) throw erroAcs(error);
    await fecharPedidosAcs(agora);
    return { ok: true };
  } catch (erro) {
    return falhaAcs('registrar a falha da coleta do ACS', erro);
  }
}

/** Botão "Atualizar". Um pedido por vez: se já há um esperando, é ele que vale. */
async function pedirAtualizacaoAcs(email) {
  try {
    const pendente = await db().from('acs_pedidos').select('pedido_por,pedido_em').is('atendido_em', null).limit(1);
    if (pendente.error) throw erroAcs(pendente.error);
    if (pendente.data && pendente.data.length) {
      return { ok: true, jaPedido: true, pedido: { pedidoPor: pendente.data[0].pedido_por, pedidoEm: pendente.data[0].pedido_em } };
    }
    const { data, error } = await db().from('acs_pedidos')
      .insert({ pedido_por: String(email || '').trim().toLowerCase() }).select('pedido_por,pedido_em').single();
    if (error) throw erroAcs(error);
    return { ok: true, jaPedido: false, pedido: { pedidoPor: data.pedido_por, pedidoEm: data.pedido_em } };
  } catch (erro) {
    return falhaAcs('registrar o pedido de atualização do ACS', erro);
  }
}

// ---- Evidências de teste (supabase-evidencias.sql) ----

const BUCKET_EVIDENCIAS = 'evidencias';
const COLUNAS_EVIDENCIA_LISTA = 'id,titulo,acs,jira,ambiente,versao,ciclo_chave,ciclo_nome,resultado,total_casos,total_imagens,arquivo_nome,criado_por,criado_em,atualizado_por,atualizado_em';

function semTabelaEvidencias(error) {
  return !!error && (error.code === '42P01' || error.code === 'PGRST205' || /does not exist|schema cache/i.test(error.message || ''));
}

/** Lista sem o relatório (o jsonb pesado só vem no detalhe). */
async function listarEvidencias() {
  try {
    const { data, error } = await db().from('evidencias').select(COLUNAS_EVIDENCIA_LISTA)
      .eq('removido', false).order('criado_em', { ascending: false }).limit(2000);
    if (error) throw Object.assign(new Error(error.message), { semTabela: semTabelaEvidencias(error) });
    return { ok: true, evidencias: (data || []).map((l) => deLinhaEvidencia(l, false)) };
  } catch (erro) {
    console.error('[supabase] falha ao listar evidencias:', erro.message);
    return { ok: false, semTabela: !!erro.semTabela };
  }
}

/** Detalhe com o relatório e a lista das imagens já enviadas. null = não existe (ou removida). */
async function lerEvidencia(id) {
  const { data, error } = await db().from('evidencias').select(COLUNAS_EVIDENCIA_LISTA + ',observacoes,dados')
    .eq('id', id).eq('removido', false).maybeSingle();
  if (error) throw Object.assign(new Error(error.message), { semTabela: semTabelaEvidencias(error) });
  if (!data) return null;
  const { data: imgs, error: erroImgs } = await db().from('evidencia_imagens').select('ref').eq('evidencia_id', id).limit(1000);
  if (erroImgs) throw new Error(erroImgs.message);
  return deLinhaEvidencia({ ...data, imagens_salvas: (imgs || []).map((i) => i.ref) }, true);
}

async function criarEvidencia(email, linha) {
  try {
    const { data, error } = await db().from('evidencias')
      .insert({ ...linha, criado_por: email, atualizado_por: email }).select('id').single();
    if (error) throw Object.assign(new Error(error.message), { semTabela: semTabelaEvidencias(error) });
    return { ok: true, evidencia: await lerEvidencia(data.id) };
  } catch (erro) {
    console.error('[supabase] falha ao criar evidencia:', erro.message);
    return { ok: false, semTabela: !!erro.semTabela };
  }
}

async function atualizarEvidencia(id, registro, email) {
  try {
    const { data, error } = await db().from('evidencias')
      .update({ ...registro, atualizado_por: email, atualizado_em: new Date().toISOString() })
      .eq('id', id).eq('removido', false).select('id').maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return { ok: false, naoEncontrada: true };
    return { ok: true, evidencia: await lerEvidencia(id) };
  } catch (erro) {
    console.error('[supabase] falha ao atualizar evidencia:', erro.message);
    return { ok: false };
  }
}

/** Exclusão lógica: os prints ficam no bucket (dá para voltar atrás pelo banco). */
async function removerEvidencia(id, email) {
  try {
    const { data, error } = await db().from('evidencias')
      .update({ removido: true, atualizado_por: email, atualizado_em: new Date().toISOString() })
      .eq('id', id).eq('removido', false).select('id').maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return { ok: false, naoEncontrada: true };
    return { ok: true };
  } catch (erro) {
    console.error('[supabase] falha ao remover evidencia:', erro.message);
    return { ok: false };
  }
}

/** Sobe o print para o bucket e registra. Reenviar a mesma ref substitui. */
async function gravarImagemEvidencia(id, ref, buffer, tipo, ext, email) {
  try {
    const caminho = `${id}/${ref}.${ext}`;
    const { error } = await db().storage.from(BUCKET_EVIDENCIAS).upload(caminho, buffer, { contentType: tipo, upsert: true });
    if (error) throw new Error(error.message);
    const { error: erroLinha } = await db().from('evidencia_imagens')
      .upsert({ evidencia_id: id, ref, caminho, tipo, bytes: buffer.length, enviado_por: email, enviado_em: new Date().toISOString() });
    if (erroLinha) throw new Error(erroLinha.message);
    return { ok: true };
  } catch (erro) {
    console.error('[supabase] falha ao gravar imagem da evidencia:', erro.message);
    return { ok: false };
  }
}

/** -> { ok, buffer, tipo } | { ok:false, naoEncontrada } */
async function lerImagemEvidencia(id, ref) {
  try {
    const { data: linha, error } = await db().from('evidencia_imagens').select('caminho,tipo')
      .eq('evidencia_id', id).eq('ref', ref).maybeSingle();
    if (error) throw new Error(error.message);
    if (!linha) return { ok: false, naoEncontrada: true };
    const { data, error: erroArq } = await db().storage.from(BUCKET_EVIDENCIAS).download(linha.caminho);
    if (erroArq) throw new Error(erroArq.message);
    return { ok: true, buffer: Buffer.from(await data.arrayBuffer()), tipo: linha.tipo };
  } catch (erro) {
    console.error('[supabase] falha ao ler imagem da evidencia:', erro.message);
    return { ok: false };
  }
}

module.exports = {
  listarEvidencias, lerEvidencia, criarEvidencia, atualizarEvidencia, removerEvidencia,
  gravarImagemEvidencia, lerImagemEvidencia,
  listarSolicitacoesAcs, lerEstadoColetaAcs, gravarCargaAcs, registrarFalhaColetaAcs, pedirAtualizacaoAcs,
  gravarExtrasAcs, lerProducaoAcs, definirResponsavelAcs,
  lerExpedicao, listarChavesExpedicoes, listarExpedicoes, criarExpedicao, atualizarExpedicao, removerExpedicao,
  contarExpedicoesExcluidas, listarExpedicoesExcluidas, restaurarExpedicao,
  criarItemExpedicao, atualizarItemExpedicao, atualizarObservacaoItem, removerItemExpedicao,
  listarDemandas, criarDemanda, atualizarDemanda, removerDemanda, listarHistoricoDemandas,
  cadastrar, entrar, lerSnapshot, gravarSnapshot, gravarHistorico, lerHistorico,
  gravarEntregas, lerEntregas, listarSprintsEntregas, listarMesesEntregas, limparEntregas,
  gravarPlanejamento, limparPlanejamento, lerPlanejamentoSprint, lerCarryOverEntregue,
  listarPlanejamentoPorSprint, resumirPlanejamento, porSemanaPlanejamento, listarItensPlanejamento,
  classificarItensPlanejamento, listarItensCarryOver, montarItensCarryOver, contarCarryOverPorSprint,
  registrarAcesso, registrarGravacaoJira, registrarVisitaDoDia, queimarPasse, listarAcessos, listarUsuarios, montarListaUsuarios, confirmarUsuarioManualmente,
  gerarPedidoDeSenha, trocarSenhaComCodigo
};
