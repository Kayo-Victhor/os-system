# Pré-implantação multi-tenant: inventário e recuperação

## Estado e limites

Este procedimento prepara uma decisão humana; **não autoriza rollout**. A release
de referência é `7a4e2636084128fab5ada7091a16c1d01919b03a`, com os quatro blocos
multi-tenant. Confirmar o SHA efetivamente aprovado se a release mudar.
Nenhuma configuração de provedor, backup, restauração ou janela real está
comprovada pela existência deste documento. As ferramentas abaixo não efetuam
remediação, migração, seed ou publicação.

## 1. Inventário exato, somente de leitura

Da raiz, com uma URL disponibilizada **fora do comando** no ambiente do processo
ou mecanismo de segredos da estação confiável:

```bash
pnpm --filter backend tenant:preflight \
  --target-env TENANT_PREFLIGHT_DATABASE_URL \
  --expected-host localhost --expected-port 5432 \
  --expected-database os_system_test --expected-user operador_de_leitura \
  --schema public \
  --release-sha 7a4e2636084128fab5ada7091a16c1d01919b03a
```

O exemplo é local e não configura credenciais. O usuário esperado deve ser a
role efetiva retornada por `current_user`, que pode diferir do login do pooler.
Não cole URLs/tokens na conversa, não os passe como argumentos e não substitua
este exemplo por credenciais reais na documentação. O SHA é informado pelo
operador e **não comprova o commit publicado**.

### Garantias e restrições

- Não lê `.env` nem aceita `DATABASE_URL` como variável de seleção. Todos os
  argumentos de alvo são obrigatórios; host, porta e banco da URL devem coincidir.
- Não altera o inventário local anterior ou suas proteções. O novo comando
  admite configuração explícita de um alvo futuro autorizado, mas só foi ensaiado
  localmente. Isso não concede autorização para consultas remotas.
- A conexão é dedicada; abre `REPEATABLE READ READ ONLY`, verifica banco, usuário,
  schema e estado transacional antes de consultar dados e encerra com `ROLLBACK`.
- Queries usam identificadores fixos qualificados por `public`, sem SQL do operador.
  Não há DDL, DML, troca de role, alteração de grants ou comandos de migrations.
- Recusa uma role para a qual `row_security_active` seja verdadeiro em qualquer
  tabela auditada, incluindo `_prisma_migrations`: uma credencial SELECT sujeita
  a RLS poderia enxergar apenas um subconjunto vazio. **Não desabilita RLS nem
  concede bypass.** A escolha de uma
  credencial com visibilidade integral e privilégios somente de leitura requer
  aprovação separada; não presumir que `anon`/`authenticated` sirvam para a auditoria.
- Limites: conexão de 10 segundos, queries de até 30 segundos no servidor e
  timeout do cliente de 35 segundos. Timeout/erro não produz um manifesto parcial
  apresentado como sucesso. Volume real pode exigir um ajuste revisado, não ignorar falhas.
- Não imprime URLs, e-mails, notas, senhas, hashes de tokens ou payloads. O
  manifesto contém IDs e referências técnicas: tratá-lo como confidencial.
- O checksum do SQL da migration 34 é fixado. Alterá-la exige revisão explícita
  dos predicados e testes; a ferramenta falha se o SQL divergir da versão revisada.

O schema precisa ter as tabelas e colunas da fundação. Uma base anterior retorna
`SCHEMA_NOT_READY_FOR_REMEDIATION_INVENTORY`, não um total zero. Para um alvo ainda
pré-fundação, restaurar uma cópia isolada, ensaiar o histórico e inventariar o
estado anterior à migration 34. Este comando não projeta nem aplica as sete migrations.

### Saída e aprovação

JSON com `formatVersion`, horário UTC do snapshot, SHA informado, identificação
de banco/schema/role/versão PostgreSQL, histórico Prisma sem logs, metadados de
constraints e nulabilidade, lista de registros, contagens e checksum SHA-256.
O host e a URL não são impressos. A identidade física do serviço deve ser
confirmada pelo operador: um hostname ou túnel não prova sozinho qual cluster atende.

Operações:

| Operação | Significado |
| --- | --- |
| `DELETE` | Exclusão prevista, incluindo filhos removidos por cascade |
| `CLEAR_TECHNICIAN` | Ordem preservada; apenas `technicianId` se torna nulo |
| `DIAGNOSTIC` | Outbox que permanece com token ou pai ausente |
| `ABORT` | Colisão de identidade ou tipo desconhecido impedindo a migration |

`records` é deduplicado por tabela, ID e operação. Motivos sobrepostos são
agregados em `reasons`; não somá-los como exclusões adicionais. `summary` inclui
operações com contagem não zero; `totals.deletedRecords` é o total deduplicado.
`migrationAborts` também identifica constraints exigidas ausentes e falhas Prisma
não resolvidas. `predictionApplicable=false` significa que os conjuntos são
condicionais: uma migration abortada não executa essas exclusões efetivamente.
Código de saída: 0 = leitura concluída sem impedimento conhecido; 1 = manifesto
com impedimento; 2 = configuração, identidade, visibilidade, schema ou execução
não permitiram concluir. **Nenhum código de saída concede aprovação de exclusão.**

O checksum abrange todo o JSON exceto o campo `checksum`, com chaves de objetos
ordenadas recursivamente, arrays na ordem emitida e UTF-8 (`canonicalJson` no
script). Para verificar, retirar somente `checksum`, aplicar essa canonicalização
e comparar SHA-256. Alterar qualquer campo invalida o checksum. Como o horário
muda, dois snapshots podem ter checksums diferentes mesmo com efeitos iguais;
comparar também `records`, metadados e contagens, não exigir hashes iguais entre leituras.

Guardar a saída em local criptografado com acesso restrito, sem anexá-la a issues
públicas ou commitar dados reais. Aprovação deve nomear responsável, banco alvo,
release, checksum do manifesto final, IDs/contagens autorizados e backup validado.
Repetir depois da parada comprovada dos escritores; diferenças exigem nova aprovação.

### Matriz de equivalência com a migration 34

| Categoria | Seleção reproduzida |
| --- | --- |
| User / Customer / pending | Tenant nulo ou não encontrado em Tenant |
| CustomerAccount | Tenant inválido ou Customer ausente/sem mesmo tenant |
| ServiceOrder | Tenant inválido ou Customer/criador ausente/sem mesmo tenant |
| Notas | Ordem ausente/inválida ou autor não nulo ausente/sem mesmo tenant |
| Eventos | Regra da nota para ator; snapshot de técnico ainda existente com tenant divergente também exclui; técnico excluído não invalida snapshot |
| Sessões / tokens | Pai ausente ou selecionado como inválido; inclui refresh de sessão sem conta removido por CASCADE |
| Outbox | Tenant inválido ou token **e pai encontrados** com tenant divergente/pai inválido, nos três tipos conhecidos |
| Atribuição | Ordem não excluída, técnico não nulo e sem User correspondente da mesma empresa |
| Outbox preservada | Token ausente, ou token existente cujo pai não existe; não confundir diagnóstico com exclusão, inclusive em PENDING |
| Abortamento | User/CustomerAccount com e-mail case-insensitive igual na mesma empresa válida, Customer compatível; tipo de outbox desconhecido |

Não há filtro de idade/expiração na remediação. Tokens expirados de identidades
válidas continuam preservados por ela. A retenção é outro processo.
Triggers customizados, permissões, falhas de lock/runtime e alterações de schema
podem causar abortamentos não previsíveis só pelos dados; ensaio continua obrigatório.
Migrations anteriores podem recusar referências/colisões antes de alcançar a 34.
Não pular, editar ou marcar uma migration aplicada para contornar esse diagnóstico.

### Testes locais sem tocar dados das bases principais

```bash
pnpm --filter backend test:tenant-preflight
pnpm --filter backend test:tenant-preflight:integration
```

Para o segundo comando, o operador disponibiliza explicitamente
`TENANT_PREFLIGHT_TEST_DATABASE_URL` no processo, apontando exclusivamente para
loopback/`os_system_test`. O teste reutiliza o guard existente; essa conexão só
administra bancos aleatórios `os_system_upgrade_test_<uuid>`. Não limpa, migra ou
insere fixtures em `os_system_test` e não aceita nome parecido ou host remoto.

O ensaio monta o histórico real de 33 migrations numa base efêmera, insere
inconsistências privilegiadas controladas e restaura as definições de FKs/guards
antes de inventariar e executar o SQL **inalterado** da migration 34. Só as bases
temporárias recebem DDL/remediação. Compara todas as exclusões e modificações
com o manifesto e verifica preservação integral dos demais campos e tenants.
Colisão e tipo desconhecido exigem abortamento e snapshot idêntico. Nome, dono e
ausência de sessões são validados antes do cleanup pelo helper de upgrade existente.

## 2. Backup recuperável — procedimento futuro, não executado

### Ficha obrigatória antes da janela

Registrar responsável pelos dados e pela recuperação, SHA alvo, identidade do
cluster/banco, versões do servidor/ferramentas, RPO máximo aceito, RTO máximo,
orçamento da janela e ponto após o qual a recuperação exige nova decisão.
Confirmar no provedor, futuramente com autorização, recursos do plano, retenção,
permissões, espaço, tempo de restauração e disponibilidade de uma instância
isolada. Backup gerenciado/PITR não são presumidos; painel indicando backup ativo
não prova recuperabilidade nem substitui ensaio.

### Produzir e verificar o artefato

Somente numa futura janela aprovada, congelar escritores e obter backup lógico
consistente com ferramenta PostgreSQL compatível. Incluir dados e schema da
aplicação, `_prisma_migrations`, enums, sequences, índices de expressão/parciais,
funções, triggers, FKs, CHECKs, RLS, policies e grants relevantes. Não limitar o
dump às seis tabelas. Se o banco tiver schemas gerenciados sem permissão de dump,
definir explicitamente escopo/mapeamento e comprovar que nenhuma dependência da
aplicação ficou de fora. Uma role filtrada por RLS não certifica backup completo.

Exemplo para um **operador autorizado posteriormente**, não comando desta tarefa:

```bash
PGSERVICE=os_system_backup pg_dump --format=custom --file=/secure/release/database.dump
pg_restore --list /secure/release/database.dump
sha256sum /secure/release/database.dump
```

`os_system_backup` é um perfil libpq privado, configurado e validado pelo operador,
não um serviço fornecido pelo repositório. Credenciais ficam em mecanismo seguro,
não em argumentos; perfis/password files exigem permissões restritas. O diretório
de exemplo deve estar em volume criptografado, fora do repositório, sem logs de
conteúdo. O formato custom **não é criptografia**. Se for necessário transportar,
criptografar com a ferramenta corporativa aprovada, manter chaves separadas e
documentar checksums do artefato original e do cifrado; nenhum transporte ocorre aqui.

Artefatos esperados: dump, checksum, listagem do conteúdo, manifesto de versões/
horário/escopo, referências de roles e grants, resultado de integridade e registro
de aprovação. A listagem deve incluir o histórico Prisma e os objetos SQL
adicionais; só conseguir ler o cabeçalho não comprova restauração completa.
Tratar todos esses arquivos como confidenciais.

### Ensaio de restauração e upgrade

1. Disponibilizar instância vazia e isolada, com destino e proprietário conferidos,
   sem conexão com produção nem workers/e-mail reais. Confirmar storage/permissões.
2. Restaurar usando o perfil libpq exclusivo dessa instância; exemplo conceitual:

   ```bash
   PGSERVICE=os_system_restore_isolated pg_restore --exit-on-error --dbname=service=os_system_restore_isolated /secure/release/database.dump
   ```

   O perfil é preparado pelo operador; confirmar seu destino antes do comando.
   Não usar `--clean`, não sobrescrever bases existentes e não restaurar roles
   gerenciadas indiscriminadamente. Ownership/roles/grants precisam de mapeamento
   explícito quando não existirem no destino; não ignorar erros nem descartar ACLs
   silenciosamente com `--no-owner/--no-acl`. Nenhuma restauração é executada aqui.
3. Verificar todos os erros do restore, contagens por tabela, amostras autorizadas,
   relações, enums, índices, funções, triggers ativos, constraints, RLS/grants e
   histórico/checksums Prisma. Verificar a regra do administrador principal.
4. Confirmar propriedade dos dados antigos pelo procedimento abaixo. Ensaiar as
   sete migrations **na cópia**, sem executar seed nem limpeza genérica de testes:
   `20261022120000`, `20261022130000`, `20261026120000`, `20261026130000`,
   `20261026140000`, `20261026150000`, `20261027120000` (nomes completos no histórico).
   Parar imediatamente se uma etapa falhar; não presumir que a 34 poderá reparar
   dados recusados por uma anterior. Não executar `migrate reset` nem `db push`.
5. No estado anterior à 34, obter manifesto read-only. Executar a 34 somente no
   ensaio autorizado e comparar conjunto de IDs excluídos, atribuições limpas e
   preservação de todos os outros dados. Verificar os seis NOT NULL, quatro FKs
   compostas validadas, CHECKs, índices de unicidade e guards; usar snapshots e
   diferenças explícitas, não apenas contagem total.
6. Medir duração do dump, restore, migrations e locks. Registrar RPO/RTO obtidos,
   ensaiar falha/deploy que não sobe e escolher recuperação. Se não couber nos
   limites aprovados, rollout continua bloqueado.

Um backup PostgreSQL não inclui automaticamente variáveis/chaves externas,
configuração/artefatos de Render e Vercel, DNS, configuração/remetentes Brevo,
backups de arquivos/Storage ou outros serviços externos. Registrar recuperação
separada desses elementos sem colocar segredos no manifesto.

## 3. Interromper todos os escritores — bloqueador operacional

Fatos do código: `server.ts` inicia HTTP e os workers de outbox/retenção no mesmo
processo. SIGTERM/SIGINT param novos ciclos, aguardam o ciclo atual e fecham HTTP/
Prisma; o limite de 15 segundos força o fechamento de conexões HTTP, **não prova
que todos os ciclos de worker ou todo escritor externo já terminaram**. Não há
chave independente de pausa de produção nos workers. `NODE_ENV=test` não é modo
de manutenção e não deve ser usado para contornar comportamento de produção.

Procedimento que o operador deverá comprovar antes de qualquer migration real:

1. Inventariar todas as instâncias, deploys antigos/novos, workers, cron/jobs,
   scripts manuais, acesso SQL privilegiado e automações externas. Inclui seed,
   `tenant:provision`, migrations e processos de retenção/outbox, não só HTTP.
2. Impedir novas entradas no caminho público **e** parar/drenar todos os processos
   escritores. Bloquear a SPA ou somente a Vercel não para workers. Suspensão de
   um tenant não é parada global: workers continuam podendo gravar estado.
3. Impedir reinício/auto-deploy/jobs durante a janela por mecanismo operacional
   aprovado e conferido no provedor. Um deploy rolling não prova que a instância
   antiga parou. Confirmar comandos reais do Render: o guia registra migrations
   no build, mas essa configuração não está versionada.
4. Confirmar término dos processos/ciclos por evidências de runtime, sessões e
   transações do banco, inclusive `idle in transaction`, jobs e prepared
   transactions quando aplicável. Consultar `pg_stat_activity`/locks com acesso
   apropriado, sem imprimir query texts/payloads. Uma única foto sem sessões não
   impede reconexões; exigir controle de reinício e acesso durante toda a janela.
5. Designar somente a conexão controlada de backup/inventário/migration para a
   janela. Repetir inventário e aprovação, obter backup final recuperável e só
   então executar o plano aprovado. Se qualquer escritor reaparecer, interromper.
6. Depois das migrations, validar o banco antes de iniciar o novo backend. Iniciar
   esse backend também libera workers; isso exige aprovação explícita, ainda
   que o tráfego HTTP público continue fechado. Conferir SHA ativo antes da abertura.

**Pendente:** não há evidência local de um mecanismo dos provedores que suspenda
todos os escritores com garantia durante build/migration e impeça reinício. Um
operador com acesso autorizado deve comprovar essa intervenção e seus critérios;
se não for possível, preparar outro plano revisado (ou um controle específico em
bloco futuro). Este documento não inventa uma garantia de pausa nem altera provedores.

## 4. Propriedade do backfill inicial — aprovação separada

`20261022120000_add_multitenant_foundation` associa **todos** os registros antigos
das seis entidades à empresa `OS System`, UUID
`00000000-0000-4000-8000-000000000001`, slug `os-system`. Isso não é decidido pela
ferramenta de remediação. Antes de aplicar essa migration no alvo:

1. Identificar precisamente tenant de destino e responsável pelos dados.
2. Inventariar os registros antigos e suas cadeias numa consulta de leitura
   apropriada ao schema real; listar IDs/contagens em relatório protegido.
3. O responsável confirma, com evidência de negócio, que **todo esse conjunto**
   pertence à empresa inicial. E-mail/documento ou ausência de tenant não provam isso.
4. Registrar aprovação explícita vinculada ao conjunto, backup e SHA. Se houver
   propriedade incerta ou dados de várias empresas, não aplicar o backfill: parar
   e exigir uma estratégia de migração revisada. Não alterar a migration histórica
   ou presumir que a limpeza posterior corrigirá uma atribuição errada.

## 5. Liberação, interrupção e recuperação

Manter a janela até conferir migrations/checksums sem falhas pendentes, seis
NOT NULL, ausência de órfãos e relações proibidas, índices por tenant, quatro FKs
compostas SQL e triggers do Bloco 3. Não aplicar diff automático do Prisma que
remova essas FKs. Confrontar exatamente os efeitos com o manifesto aprovado.

Confirmar frontend e backend compatíveis nos respectivos domínios/serviço ativo.
Frontend antigo não fornece contexto; backend antigo não isola tenants. A
sequência genérica de deploy sem interrupção de DEPLOYMENT.md não se aplica
automaticamente a esta transição. Testar saúde/proxy e, com dados e ações
explicitamente autorizados, login/recuperação A/B, sessões, negação cruzada,
cadastro, ordens/atribuições, notas, relatórios, SLA, paginação e portal.
Health 200 não prova conectividade do banco nem sucesso de workers/e-mail.

Se surgir writer antigo, SHA desconhecido, exclusão não aprovada, divergência de
manifesto, falha de constraint/migration, acesso cruzado ou falha reproduzível nos
smokes, não abrir tráfego. Monitorar latência, contenção, 5xx, conflitos e outbox
nos limites aprovados no ensaio. Não iniciar novas empresas por inferência.

A migration 34 é atômica; o conjunto das sete migrations não é uma transação
única. Falha tardia não desfaz etapas anteriores. Rollback de código exige
compatibilidade com o banco atual; não recupera exclusões. Restaurar backup exige
parada, aprovação, ponto de recuperação/perda estimada e versões alinhadas ao
schema restaurado. Correção forward-only é uma decisão revisada separada.
Não editar histórico, não marcar migration aplicada só para desbloquear deploy,
não usar SQL inverso ou reset automático. Logs de diagnóstico ficam protegidos.

Permanecem bloqueadores de rollout: inventário real aprovado, propriedade do
backfill, backup/restauração medidos, mecanismo comprovado de parada, identificação
das versões/configurações publicadas e autorização para os smokes mutáveis.
