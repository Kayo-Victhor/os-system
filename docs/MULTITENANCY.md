# Fundação multi-tenant

## Estado desta etapa

`Tenant` representa uma empresa no OS-SYSTEM. Cada empresa possui UUID, nome,
slug único, estado `ACTIVE` ou `SUSPENDED` e timestamps. A migration
`20261022120000_add_multitenant_foundation` cria a empresa inicial:

```text
id:   00000000-0000-4000-8000-000000000001
nome: OS System
slug: os-system
```

Esse identificador é deliberadamente estável para que a migration e o seed
idempotente reconheçam a mesma empresa. Registros existentes são associados a
ela durante a migration.

## Entidades com tenant próprio

Os seguintes modelos possuem `tenantId` nullable durante a fase de expansão:

- `User`;
- `Customer`;
- `CustomerAccount`;
- `ServiceOrder`;
- `PendingCustomerRegistration`;
- `EmailOutbox`.

Há índices nas colunas usadas pelas futuras consultas por empresa e foreign
keys com exclusão restrita. Um administrador principal exige `tenantId` e existe
no máximo um por empresa.

A migration adicional `20261022130000_require_primary_admin_role` garante
também `isPrimaryAdmin=true ⇒ role=ADMIN`. Essa constraint CHECK e o índice
único parcial por empresa são SQL específico do PostgreSQL, não representados
integralmente no schema Prisma. Devem ser preservados e revisados ao gerar
migrations futuras; o fluxo de migrations aplica esses arquivos normalmente.

As entidades abaixo herdam o tenant de sua relação pai e não duplicam a coluna:

- `RefreshToken` e `PasswordResetToken` por `User`;
- `CustomerSession`, refresh tokens e tokens de recuperação por
  `CustomerAccount`;
- token de confirmação por `PendingCustomerRegistration`;
- eventos e notas por `ServiceOrder`.

## Seed

Com `ADMIN_EMAIL` e `SEED_ADMIN_PASSWORD` configurados:

```bash
pnpm --filter backend seed
```

O seed localiza ou cria a empresa inicial e configura o seu administrador
principal. Repetir o comando preserva os identificadores e atualiza somente as
credenciais configuradas para esse administrador.

UUID e slug são verificados em conjunto antes de qualquer mudança no
administrador. Uma divergência interrompe a transação sem renomear empresas ou
trocar credenciais. Execuções concorrentes do seed são serializadas por lock
transacional, inclusive quando a empresa inicial ainda não existe.

## Provisionamento manual

Configure as credenciais somente no ambiente do processo e execute:

```bash
PROVISION_TENANT_NAME="Empresa Exemplo" \
PROVISION_TENANT_SLUG="empresa-exemplo" \
PROVISION_ADMIN_EMAIL="admin@example.com" \
PROVISION_ADMIN_PASSWORD="uma-senha-segura" \
pnpm --filter backend tenant:provision
```

O slug é normalizado para minúsculas e aceita somente letras ASCII, números e
hífens entre segmentos. Slugs reservados ou duplicados são rejeitados. Empresa
e administrador são criados na mesma transação; uma falha não deixa dados
parciais. Senhas e tokens não são escritos nos logs.

Conflitos de identidade são comparados sem distinguir maiúsculas e minúsculas
em `User` e `CustomerAccount`, usando o mesmo lock transacional por e-mail dos
serviços existentes. A política permanece global durante esta fase.

## Autenticação por empresa (Bloco 2)

As entradas de autenticação são `/empresa/:slug/login` (equipe) e
`/empresa/:slug/customer/login` (portal). O cliente HTTP extrai exclusivamente
o slug dessa rota e envia `x-tenant-slug` em login, consultas autenticadas,
refresh, logout, cadastro e recuperação. CORS local e o proxy autenticado da Vercel
permitem esse cabeçalho; caminhos da API, cookies e assinatura HMAC permanecem
inalterados. O cabeçalho seleciona contexto, não concede autorização.

O backend resolve o slug em `Tenant` a cada requisição: ausência ou formato
inválido retorna 400, empresa inexistente retorna 404 e suspensão retorna 403.
Não há empresa padrão. Rotas antigas de login, portal e recuperação exibem
uma orientação para obter o endereço da empresa, sem redirecionamento automático.

Login interno consulta e-mail e tenant ativos. Login do portal exige também
que `CustomerAccount` e seu `Customer` pertençam à mesma empresa. Contas com
`tenantId` nulo não autenticam. Os JWTs incluem `tenantId` validado; tokens
anteriores sem essa claim são rejeitados. Um refresh ainda válido pode renovar
a sessão somente no contexto correto; sem ele, é necessário novo login. Em cada uso,
o middleware verifica novamente o vínculo da identidade e o estado da empresa
no banco, além das validações de sessão e papel já existentes.

Refresh e logout derivam a empresa pela identidade associada ao token opaco.
Um contexto incompatível não renova nem revoga a sessão de outra empresa.
Suspender uma empresa bloqueia login, refresh e requisições autenticadas já
emitidas. A suspensão não apaga sessões: se reativada, sessões não expiradas
ou revogadas podem voltar a funcionar. Os cookies continuam separados por
identidade (equipe/cliente), não por empresa; o mesmo navegador não mantém
sessões simultâneas de duas empresas para a mesma identidade.

Pedidos de recuperação preservam a resposta genérica, inclusive para uma
conta de outra empresa. O consumo do token revalida a empresa, mantém uso
único/expiração e revoga as sessões correspondentes. Novas mensagens da outbox
incluem tenant e slug para gerar links de recuperação com o contexto correto.
Links antigos sem empresa não escolhem silenciosamente um tenant.

Criação administrativa de usuários internos propaga o tenant resolvido. A
unicidade de identidade continua global.

### Cadastro público existente

O cadastro usa `/empresa/:slug/registrar`; a mensagem de confirmação aponta
para `/empresa/:slug/confirmar-cadastro`. Cadastro, reenvio e confirmação na API
também exigem contexto ativo. As rotas antigas sem empresa não criam novos
cadastros: a API retorna 400, sem fallback para a empresa inicial.

`PendingCustomerRegistration.tenantId` recebe a empresa validada. O token e a
mensagem `EmailOutbox` são persistidos na mesma transação, com `tenantId` e
`tenantSlug` coerentes. A confirmação deriva a empresa do cadastro pendente,
rejeita contexto divergente e cria `Customer` e `CustomerAccount` nessa empresa
na mesma transação de consumo do token. `tenantId` arbitrário no payload não
seleciona empresa. Suspensão, expiração e ausência de vínculo impedem consumo.

Os três fluxos usam a ordem de locks empresa → advisory lock de e-mail →
cadastro/token. O lock compartilhado da empresa preserva o estado ativo até
o término da transação. Falhas revertem as escritas, sem identidades parciais.
A outbox não entrega confirmação com empresa ausente, suspensa ou divergente.

Pedidos repetidos só atualizam um cadastro pendente da mesma empresa. Como a
unicidade ainda é global, pedidos de outra empresa retornam a mesma mensagem
genérica, sem transferir o cadastro nem rotacionar seu token. Registros
históricos órfãos não são corrigidos automaticamente, não recebem reenvio e
não podem ser confirmados. Seu tratamento explícito permanece pendente; não
há associação automática por e-mail nem migração de dados nesta correção.

## Isolamento operacional (Bloco 3)

Todos os serviços expostos à equipe recebem obrigatoriamente o tenant resolvido
pelo middleware. O helper `requireTenantId` falha antes de consultas quando um
chamador omite o contexto em runtime: o Prisma não pode ignorar silenciosamente
um filtro `undefined`. Não há fallback para a empresa inicial. O tenant do
payload não seleciona a empresa nem é utilizado como prova de autorização.

O isolamento cobre:

- usuários: lista, filtro de papel, detalhe, atualização, exclusão e contagem
  dos administradores restantes; os controles do administrador principal continuam;
- clientes: pesquisa, paginação, detalhe, criação, edição e lifecycle;
  técnicos continuam vendo somente clientes de suas ordens;
- ordens: criação, detalhe, edição, exclusão, mudança de status/prioridade e
  atribuição/remoção de técnico, com validação de cliente, criador e técnico;
- eventos e notas: acesso pela ordem autorizada e validação do autor;
- portal: perfil, ordens próprias e histórico visível, sem notas internas ou SLA;
- relatórios: distribuições, carga, séries de criação/conclusão e consulta
  auxiliar da primeira conclusão, filtradas na agregação no PostgreSQL;
- fila SLA: tenant aplicado no SQL antes de ordenar, paginar e contar;
  permanece a transação `RepeatableRead`, sem consultas adicionais por ordem.

Conhecer o UUID de outra empresa produz a mesma ausência de recurso (404) que
um UUID inexistente. Referências inválidas para cliente/técnico são rejeitadas
sem retornar dados externos. As permissões de ADMIN, ATTENDANT e TECHNICIAN
continuam sendo uma condição adicional ao tenant.

### Integridade PostgreSQL

`20261026120000_enforce_operational_tenant_integrity` adiciona chaves únicas
`(tenantId, id)` em User/Customer, índices por tenant e cliente/técnico na ordem
e FKs compostas para cliente, criador, técnico e conta do cliente. As FKs
originais mantêm suas ações de exclusão (inclusive `SET NULL` de técnico e
`CASCADE` de conta); as adicionais verificam o estado final sem apagar tenant.

Eventos e notas não recebem coluna de empresa duplicada. Triggers verificam
empresa da ordem, autor e técnicos de snapshots existentes. A migration
`20261026140000_serialize_tenant_history_writes` substitui os locks compartilhados
por escritas de versão (`SET tenantId = tenantId`) na ordem e nos usuários
referenciados, em ordem de ID e sem alterar a empresa ou os timestamps de negócio.
Só adquirir `FOR SHARE` não basta: um `RepeatableRead` anterior pode não enxergar
o histórico recém-confirmado ao transferir um autor. Com a escrita de versão,
o PostgreSQL aborta o snapshot obsoleto com `40001`; em `ReadCommitted`, a
transferência vê o histórico confirmado e é recusada pelo guard. A empresa
de uma ordem com histórico não pode ser alterada; um autor/técnico não pode ser
movido para empresa incompatível com seu histórico. Exclusão de autor continua
preservando o histórico com autor nulo. Snapshots podem sobreviver a um técnico
excluído. `20261026130000_validate_tenant_history` recusa histórico existente
com referências entre empresas conhecidas, sem tentar repará-lo.

As escritas de versão aumentam contenção e WAL em ordens/autores com muitas
notas/eventos; não há medição de capacidade de produção neste bloco. O guard
ordem→usuários pode inverter locks com exclusão de técnico (usuário→ordem pelas
FKs). Os testes forçam e observam esse deadlock: o PostgreSQL escolhe uma vítima
com `40P01` e reverte a transação inteira, sem histórico parcial. No adapter-pg
7.9.1 foi observado `P2039` com causa `originalCode=40P01`; `40001` é mapeado a
`P2034` (SQL raw também pode retornar `P2010` com SQLSTATE). Somente esses
conflitos identificados são tratados como HTTP 409 nas mutações
operacionais, inclusive notas e exclusão de usuários. **Não há retry automático**:
o operador deve recarregar/reavaliar e repetir a operação inteira. Não repetir
uma instrução dentro da transação já abortada nem garantir sucesso silencioso.

As FKs adicionais, triggers e o CHECK de ordem exigindo tenant são SQL
deliberado, não inteiramente representados pelas relações nullable do Prisma.
Não aceitar sua remoção automática em migrations futuras: revisar o SQL e
manter os testes de integridade. A unicidade global de e-mail/documento não mudou.

### Órfãos e aplicação das migrations

Os seis campos permanecem nullable nesta expansão. O CHECK
`ServiceOrder_requires_tenant_check` é `NOT VALID`: preserva ordens históricas
sem dono, mas impede novas ordens ou atualizações de ordens sem tenant. Isso
**não** equivale a certificar que todos os dados históricos estejam íntegros.
As FKs compostas usam a semântica padrão para campos nulos; filtros explícitos
da aplicação continuam obrigatórios. Escritas diretas de identidades/clientes
órfãos ainda não são impedidas universalmente pelo banco.

| Tabela | `tenantId` nullable | Proteção de novas escritas |
| --- | --- | --- |
| ServiceOrder | Sim, para legado | CHECK `NOT VALID` rejeita INSERT/UPDATE nulo; FKs compostas verificam vínculos não nulos |
| User | Sim | Serviços/contexto exigem tenant; principal ADMIN tem CHECK próprio; SQL direto pode criar órfão não principal |
| Customer | Sim | Serviços/contexto exigem tenant; SQL direto ainda pode criar órfão |
| CustomerAccount | Sim | Fluxos autenticados exigem cadeia da mesma empresa; FK composta não impede tenant nulo por SQL direto |
| PendingCustomerRegistration | Sim | Cadastro público exige contexto explícito; SQL direto continua nullable |
| EmailOutbox | Sim | Fluxos de empresa propagam contexto; registros legados/jobs não recebem tenant por inferência |

As FKs usam `MATCH SIMPLE`: qualquer componente nulo dispensa a verificação
composta, não constitui prova de integridade. Eventos/notas não têm tenant
duplicado: o guard exige ordem identificada e valida todas as referências a
usuários ainda existentes; snapshots de técnicos excluídos são preservados.
Nenhum endpoint autorizado cria/adota órfãos. Esta etapa não impede um operador
com SQL privilegiado de criar todos os tipos de órfão ou de desabilitar triggers.

Registros com tenant nulo ficam fora das consultas e alterações autorizadas.
Uma conta órfã ligada a cliente identificado não expõe seu status e bloqueia
o lifecycle desse cliente, evitando exclusão indireta da conta por cascade.
Não há adoção automática por e-mail, pelo slug atual ou pela empresa inicial.

Antes de aplicar em qualquer ambiente com histórico real:

1. Fazer backup verificável e inventário somente de leitura dos seis campos
   nullable e de todas as referências entre empresas.
2. Identificar a origem e o proprietário a partir de evidências do negócio;
   unicidade de e-mail não é prova suficiente de propriedade.
3. Revisar uma estratégia explícita por registro: vínculo comprovado em toda a
   cadeia, ou quarentena/arquivamento quando não houver evidência. Não apagar
   nem reatribuir silenciosamente.
4. Executar eventual reparação em migration/ferramenta revisada e transacional,
   considerando os validadores de histórico; os endpoints não transferem tenant.
5. Validar contagens e relações antes/depois, o CHECK histórico e somente então
   avaliar `NOT NULL` nos seis campos.

As migrations recusam referências cruzadas existentes; corrigir a origem com
uma estratégia aprovada, não remover as proteções para permitir o deploy.
Neste bloco, migrations e testes foram executados somente em bases locais de
teste; o banco de desenvolvimento não foi atualizado nem houve acesso remoto.

Os testes reproduzíveis de duas empresas estão em
`apps/backend/tests/integration/operational-tenants.integration.test.ts`.
Executar pelo runner existente do backend com `.env.test` local corretamente
configurado. A suíte também verifica as constraints diretamente no PostgreSQL,
concorrência de autor e lifecycle, quarentena, relatórios, portal, paginação e permissões.

Os testes em `tenant-upgrade.integration.test.ts` usam o Prisma CLI e o histórico
real até a migration anterior ao Bloco 3, criam dados legados e aplicam as três
migrations operacionais. Verificam preservação/quarentena do órfão pela API real,
rejeição de nova ordem nula e histórico Prisma final. Outro cenário exige falha
controlada da validação quando há história entre empresas, preserva os dados e
confere o registro de migration com falha. Ambos removem a base temporária local
criada pelo teste, sem limpar desenvolvimento/produção. Exigem credencial local
com permissão de criar/remover bases e `.env.test` em `localhost/os_system_test`.

`tenant-history-concurrency.integration.test.ts` usa conexões independentes,
snapshots explícitos e barreiras por PID (`pg_blocking_pids`), não atrasos como
prova de concorrência. Cobre os dois ordenamentos de transferência/gravação em
ReadCommitted/RepeatableRead, notas/eventos, exclusão concorrente e estado final.

### Autorização da nota versus reatribuição

Criar uma nota valida a empresa e, para TECHNICIAN, a atribuição sob
`SELECT ... FOR UPDATE` da ordem, mantido até o commit da mesma transação.
O teste de ator anterior é uma leitura sem lock; a sequência de locks de escrita
continua ordem→usuários, como no trigger. ADMIN/ATTENDANT mantêm as permissões
anteriores; não recebem a condição de atribuição exclusiva do técnico.

Se a nota obtiver o lock primeiro, a reatribuição aguarda seu commit. Se a
reatribuição confirmar primeiro, o predicado do técnico é reavaliado depois da
espera em ReadCommitted e a nota recebe 404, sem escrita parcial. Em um isolamento
que rejeite snapshot obsoleto, o conflito continua sendo tratado como 409, não
como autorização concedida. O trigger de tenant não substitui esta autorização.

`note-assignment-concurrency.integration.test.ts` controla ambos os ordenamentos
com PostgreSQL real e HTTP, bloqueios observáveis e administrador/autor/técnicos
distintos. Confere atribuição final, notas, eventos e campos funcionais persistidos.
Deadlocks com exclusão de usuário ainda são possíveis e seguem o tratamento
explícito de 409, sem retry automático descrito acima.

A matriz de histórico também lê snapshots JSON diretamente do PostgreSQL para
comparar timestamps, conclusão, SLA, status/prioridade e usuários após commit e
rollback. Inclui autor e técnicos distintos e atualização de histórico existente
por SQL. Não há rota HTTP de edição de histórico nem de transferência de empresa:
o payload de ordem com tenant é rejeitado e a ordem com histórico não pode trocar
tenant nem por SQL normal. Não se criou uma rota administrativa para testes.

O helper de upgrade protege a conexão inicial e tenta a limpeza da base criada,
da conexão e do diretório independentemente. Falhas de cleanup são agregadas sem
esconder a primeira causa. Testes sem banco simulam conexão indisponível e falha
de encerramento, verificando remoção do diretório. A remoção de banco continua
condicionada à criação, nome exclusivo temporário, proprietário e ausência de
sessões; nunca utiliza `os_system_test` como alvo de cleanup.

### Rollout coordenado (procedimento proposto, não executado)

O backend `8584715` ainda cria ordens sem tenant: **não pode receber escritas
depois da aplicação do CHECK**. O Vercel pode publicar o frontend separadamente,
mas isso não troca o backend do Render, cujo deploy é manual. Não aplicar estas
constraints em tráfego servido pela versão antiga, nem reverter somente o
backend para essa versão depois de aplicá-las.

Para este conjunto de migrations/código, usar uma janela coordenada:

1. Identificar os SHAs completos e artefatos alvo de frontend/backend; conferir
   backup/restauração e inventário das referências/órfãos antes da janela.
2. Bloquear tráfego de escrita/entrada no caminho público e parar/drenar o
   backend antigo no Render e quaisquer processos que escrevam no mesmo banco.
   Um aviso visual no frontend não é bloqueio suficiente. Confirmar ausência de
   instâncias antigas ativas; se não puder garantir isso, não aplicar migrations.
3. Na janela sem escritores, aplicar as três migrations operacionais pelo
   procedimento aprovado de deploy; falha da validação de histórico interrompe
   o rollout para remediação explícita, não para remoção das constraints.
4. Publicar manualmente no Render o backend completo que escreve tenantId e
   possui isolamento operacional e tratamento de conflitos. Impedir deploy
   automático de versões antigas. Conferir commit ativo/live nos painéis,
   logs de inicialização e histórico de migrations, antes de liberar tráfego.
5. Conferir na Vercel o deployment efetivamente associado ao domínio de produção
   e seu SHA, o proxy HMAC e a seleção de empresa. Se a Vercel tiver publicado
   antes, manter a janela: frontend novo não corrige um backend antigo.
6. Validar saúde/proxy sem credenciais, depois smoke autenticado por papel e
   tenant: criação (tenant persistido), atribuição, notas, eventos, portal e
   negação cruzada. Só reabrir após aprovação. Não habilitar novas empresas por
   este bloco: unicidade global e remediação de órfãos seguem pendentes.

Se for necessário evitar a janela, exige outro plano expand/contract revisado:
publicar primeiro um backend compatível que preencha tenantId em todas as escritas,
provar que nenhum escritor antigo permanece e só então aplicar constraints.
Esse artefato intermediário não foi preparado/validado aqui. Rollback de código
precisa manter um escritor compatível com o schema; migrations não têm reversão
automática. Nenhuma destas etapas remotas foi executada ou certificada.

## Limitações deliberadas

Esta fundação ainda não torna múltiplas empresas seguras para operação real:

- a identificação e remediação de órfãos históricos em ambientes reais ainda
  precisam de validação operacional; não há `NOT NULL` universal;
- e-mails de `User`, `CustomerAccount` e cadastros pendentes continuam com as
  restrições globais atuais;
- `Customer.document` continua globalmente único;
- registros históricos órfãos continuam exigindo tratamento explícito;
- não há RLS tenant-aware. O RLS e a revogação de grants de `Tenant` servem
  apenas como defesa contra acesso direto pela Data API.

Até que unicidade de identidade e órfãos tenham tratamento validado, o comando
de provisionamento deve ser tratado como preparação administrativa, não como
certificação de prontidão para ativar múltiplas empresas em produção.
