-- Rode este script uma vez no SQL Editor do Supabase (depois dos outros acs).
-- Tela "Demandas": responsavel de cada demanda.
--
-- Dois responsaveis, de proposito:
--   - responsavel_tecnico: o que esta no ACS (vem do coletor, automatico);
--   - acs_responsaveis: quem a equipe escolheu na tela (o desenvolvedor).
--     Tabela a parte para a carga do coletor nunca apagar a escolha.
--
-- Pode rodar mais de uma vez. RLS ligado e nenhuma politica, como nas demais.

alter table public.acs_solicitacoes
  add column if not exists responsavel_tecnico text;

create table if not exists public.acs_responsaveis (
  numero bigint primary key,          -- SQ_SOLICITACAO
  responsavel text not null check (char_length(responsavel) between 1 and 80),
  definido_por text not null,         -- e-mail de quem escolheu
  definido_em timestamptz not null default now()
);

alter table public.acs_responsaveis enable row level security;
revoke all on table public.acs_responsaveis from anon, authenticated;

-- Confirma: a coluna nova e a tabela nova (com rowsecurity = true).
select 'coluna' as o_que, column_name as nome, null::boolean as rowsecurity
from information_schema.columns
where table_schema = 'public' and table_name = 'acs_solicitacoes' and column_name = 'responsavel_tecnico'
union all
select 'tabela', tablename, rowsecurity from pg_tables
where schemaname = 'public' and tablename = 'acs_responsaveis';
