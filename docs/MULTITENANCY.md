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

Os seguintes modelos possuem `tenantId` e relação `Tenant` obrigatórios após a
migration `20261027120000_remediate_orphans_require_tenant` (eram nullable na expansão):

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
em `User` e `CustomerAccount`, usando o mesmo lock transacional por empresa e
e-mail dos serviços existentes. Empresas diferentes podem reutilizar o e-mail.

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
unicidade de identidade é por empresa desde o Bloco 4.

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

Pedidos repetidos só atualizam um cadastro pendente da mesma empresa. Pedidos
de outra empresa criam um cadastro independente e retornam a mesma mensagem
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
manter os testes de integridade. A unicidade de e-mail/documento foi posteriormente
limitada por empresa no Bloco 4, sem remover estas proteções operacionais.

### Órfãos e aplicação das migrations — estado histórico até a migration 33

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
   esta etapa isolada: remediação real de órfãos e validação operacional seguem pendentes.

Se for necessário evitar a janela, exige outro plano expand/contract revisado:
publicar primeiro um backend compatível que preencha tenantId em todas as escritas,
provar que nenhum escritor antigo permanece e só então aplicar constraints.
Esse artefato intermediário não foi preparado/validado aqui. Rollback de código
precisa manter um escritor compatível com o schema; migrations não têm reversão
automática. Nenhuma destas etapas remotas foi executada ou certificada.

## Unicidade e quarentena explícita (Bloco 4)

### Inventário e política

`20261026150000_scope_identity_uniqueness` substitui somente quatro índices:

| Restrição anterior | Regra atual no PostgreSQL |
| --- | --- |
| `User_email_key` | Único `(tenantId, lower(email))` |
| `CustomerAccount_email_key` | Único `(tenantId, lower(email))` |
| `PendingCustomerRegistration_email_key` | Único `(tenantId, lower(email))` |
| `Customer_document_key` | Único `(tenantId, upper(regexp_replace(document, '[^a-zA-Z0-9]', '', 'g')))` |

E-mails novos passam por `trim().toLowerCase()`. O índice rejeita diferenças de
caixa mesmo em escrita SQL direta; CHECKs rejeitam espaços externos comuns.
As consultas de identidade são case-insensitive e sempre incluem a empresa.
O helper `identityEmailFilter` escapa `_`, `%` e barra invertida: o `ILIKE` do
Prisma não pode interpretar o endereço como padrão SQL e selecionar outra conta.
O documento novo é canônico: somente letras ASCII/números, letras maiúsculas,
sem pontuação. Essa é uma regra de identificação, não validação de CPF/CNPJ.
O índice normaliza também valores históricos, que não são reescritos. A consulta
de conflito de documento usa exatamente a mesma expressão, evitando que um
legado formatado seja ignorado na confirmação. E-mail de contato em `Customer`
não ganhou unicidade e não reserva uma identidade de login.

Permanecem globais os UUIDs, slug da empresa, hashes de tokens, deduplicationKey
da outbox e relações um-para-um por ID (por exemplo, `customerId` da conta).
O índice parcial do administrador principal, as FKs e triggers operacionais
dos blocos anteriores permanecem intactos. Não há alias de unicidade global
de e-mail/documento coexistindo com os novos índices.

Índices de expressão e CHECKs são SQL versionado, não `@@unique` Prisma.
Não voltar a usar `findUnique({email})` nem recolocar `@unique` nesses campos.
Gerar SQL futuro com revisão manual: preservar esses quatro índices, as FKs
compostas, CHECKs e triggers, mesmo que o Prisma não os represente integralmente.

A inspeção somente de leitura do diff banco→schema com Prisma 7.9.1 confirmou
que ele propõe remover `CustomerAccount_tenant_customer_fkey` e as três FKs
`ServiceOrder_tenant_creator_fkey`, `ServiceOrder_tenant_customer_fkey` e
`ServiceOrder_tenant_technician_fkey`. **Esse SQL não foi aplicado e não deve
ser aceito automaticamente**. Os índices de expressão não foram propostos para
remoção nessa inspeção. A aplicação do histórico SQL versionado preservou todas
as proteções; o schema Prisma isoladamente não as reproduz integralmente.

### Concorrência, cadastro e recuperação

O advisory lock compartilhado usa `JSON.stringify([tenantId, emailNormalizado])`.
Criação/edição interna, bootstrap e confirmação compartilham a mesma chave
na mesma empresa. O lock de uma empresa não reserva o e-mail em outra.
Conflito entre `User` e `CustomerAccount` da mesma empresa continua proibido
nos serviços transacionais; índices isolados não substituem esse lock.
SQL privilegiado que ignore esses serviços ainda pode violar essa regra
entre tabelas: não há trigger de reserva de identidade entre tabelas.

Preserva-se a política anterior: um pending não verificado **não reserva**
e-mail contra criação administrativa interna (evita bloquear equipe com
cadastro público não confirmado). Se a criação interna vencer, a confirmação
é recusada, sem criar Customer parcial. Pedidos concorrentes do mesmo cadastro
rotacionam uma única linha/token dentro da empresa; o índice recusa duas linhas
mesmo com diferença de caixa. Não existe adoção de pending órfão: uma solicitação
nova cria outra linha, com outro token e a empresa explícita, preservando o órfão.

Login interno/portal e recuperação escolhem exclusivamente a empresa resolvida.
As respostas públicas continuam genéricas. A outbox usa IDs globais dos tokens,
revalida empresa/slug ativo, destinatário e cadeia da identidade antes de enviar;
eventos sem contexto ou inconsistentes são marcados inválidos, não reenviados
por inferência. Nenhum mecanismo de JWT, cookie, HMAC, CSRF ou proxy foi trocado.

### Inventário reproduzível, somente de leitura

Da raiz do monorepo:

```bash
pnpm --filter backend tenant:inventory --test
pnpm --filter backend tenant:inventory --development
pnpm --filter backend test:tenant-inventory
```

O comando exige o modo explícito, lê a configuração correspondente e só aceita
loopback com o nome exato `os_system_test` ou `os_system`. Usa transação read-only,
mostra contagens/metadados, nunca e-mails, documentos, tokens ou URLs credenciadas.
Também conta filhos de pais órfãos. Schema antigo é reportado `PRE_FOUNDATION`,
não tratado como se tivesse tenant. Não é ferramenta de reparação ou exclusão.

Inventário local anterior à alteração em 26/10/2026: `os_system_test` tinha
zero registros nas seis tabelas e zero filhos órfãos. O desenvolvimento local
estava **anterior à fundação**, sem as colunas tenant: User=3, Customer=2,
CustomerAccount=1, ServiceOrder=2, PendingCustomerRegistration=0, EmailOutbox=3.
Não se pode classificar esses dados como órfãos pelo schema novo ainda não
aplicado. Nenhuma migration/limpeza foi executada nessa base.

### Estratégia de remediação anterior — substituída pela migration 34

Até a migration 33, os seis `tenantId` permaneciam nullable deliberadamente. Essa
política de quarentena foi substituída pela política explícita abaixo. O inventário
anterior não atesta
origem empresarial de dados reais nem converte ausência de evidência em vínculo.
User/Customer/conta/pending continuam em quarentena pelos filtros e autenticação;
outbox órfã não entrega links. SO mantém seu CHECK já existente contra novas
escritas nulas. Não adicionar `NOT NULL` enquanto todos os seis inventários,
cadeias filhas e processos escritores não tiverem remediação validada.

Para dados reais, o procedimento por registro continua: comprovar propriedade
de toda a cadeia por evidência externa, aprovar um reparo transacional explícito
ou manter em quarentena. Não associar automaticamente a `OS System`, não usar
apenas e-mail/documento como prova. Sem evidência, o registro não volta ao uso.
Uma futura migration `NOT NULL` deve ter preflight que recuse qualquer órfão
remanescente antes do DDL; esta migration não muda nulabilidade.

Não foi necessária limpeza de dados preexistentes: a base de teste estava vazia.
A base descartável `os_system_test` foi reconstruída explicitamente durante a
validação, depois do ajuste da nova migration para uma instrução `DO` atômica,
evitando alterar checksums manualmente. Só fixtures e histórico de teste foram
descartados; configuração local exata foi validada antes do reset. Nenhuma
migration histórica foi editada. Desenvolvimento e produção não foram alvos.
As suites descartam suas próprias fixtures pelo reset protegido, agora limitado
a loopback e **exatamente** `os_system_test` (substring `test` não basta).
Os testes de upgrade criam/removem apenas suas bases aleatórias
`os_system_upgrade_test_<uuid>` com verificação de dono e ausência de sessões.
A migration 34 agora contém exclusão explícita de órfãos; ela não foi executada
em desenvolvimento nem em produção nesta validação.

### Upgrade e rollout

A nova migration é transacional, bloqueia escritores durante o preflight/DDL e
aborta com `Identity preflight:` em colisões case-insensitive, colisões
User/CustomerAccount ou documentos canonicamente duplicados na mesma empresa.
Também recusa espaços externos de e-mail e documento canonicamente vazio.
Não imprime valores conflitantes. Não normaliza nem apaga linhas.
Duplicatas entre empresas passam; duplicatas dentro da empresa exigem remediação
explícita antes de repetir. Se houver falha, revisar a mensagem segura da CLI e
o estado real antes de resolver o registro Prisma; não declarar aplicada uma
migration abortada. Preflight e DDL ficam em uma única instrução `DO` atômica:
não se deixa uma transação explicitamente abortada na conexão do runner, o que
poderia mascarar o diagnóstico original ao registrar a falha.

Usar a mesma janela coordenada do Bloco 3, incluindo esta quarta migration e o
backend que não usa chaves globais de e-mail. Escritores antigos com locks
globais/consultas globais não podem coexistir depois da mudança. Não reverter
somente código para uma versão que escolha identidade por e-mail global.
Não há rollback automático do banco: voltar à unicidade global poderia falhar
depois de reutilização legítima entre empresas. Plano reverso exige análise
de dados e aprovação específicos; nada disso foi executado remotamente aqui.

`tenant-identity-upgrade.integration.test.ts` aplica o histórico real numa base
vazia e faz upgrade das 32 migrations anteriores: preserva órfãos, verifica as
proteções operacionais e testa falha atômica de preflight de e-mail, documento e
identidade cruzada. Os testes de isolamento e de concorrência do Bloco 3 permanecem.

Validação anterior à remediação em 27/10/2026: backend 563/563, frontend 25/25, Chromium 26/26,
inventário 3/3 e testes novos focados 22/22; validate/generate, typechecks, builds
e lint disponíveis aprovados. Histórico de teste com 33 migrations aplicadas,
sem falhas pendentes ou divergências de checksum. Nenhuma base/diretório
temporário de upgrade ficou pendente. Isso não certifica dados ou capacidade
de produção nem substitui a janela de rollout e a remediação reais.

## Remediação definitiva e tenant obrigatório — migration 34

Ferramenta read-only, matriz de equivalência, backup/restauração e gates de
rollout: [Pré-implantação multi-tenant](MULTITENANT-ROLLOUT.md). O manifesto não
autoriza exclusões; o rollout real permanece bloqueado pelas evidências operacionais.

`20261027120000_remediate_orphans_require_tenant` substitui a quarentena pela
eliminação aprovada de dados sem vínculo empresarial seguro. Não adota registros
na empresa inicial, não apaga `Tenant` e não introduz tenant padrão.

### Classificação e atomicidade

- User, Customer e cadastro pendente: inválidos se o tenant for nulo ou inexistente.
- CustomerAccount: também inválida se seu Customer não existir ou pertencer a outra empresa.
- ServiceOrder: também inválida se Customer ou criador obrigatório estiver ausente
  ou fora da empresa. Uma atribuição opcional inválida é apenas removida, mantendo
  a ordem, timestamps e SLA; não se inventa evento de negócio.
- Notas/eventos: removidos se dependerem de ordem inválida ou de autor/ator não
  nulo ausente ou de outra empresa. Snapshot de técnico excluído continua válido;
  snapshot que referencia técnico ainda existente de outra empresa não é válido.
- Outbox: removida se seu tenant for inválido ou se o token relacionado ainda
  existente depender de identidade inválida/outra empresa. Ausência do token
  isoladamente não torna inválido um envio histórico: consumo e retenção removem tokens.
- Sessões, refresh tokens, tokens de recuperação e confirmação de identidades
  removidas são excluídos explicitamente, incluindo filhos cujo pai já não exista.

A ordem de remoção considera histórico, ordens, outbox, sessões/tokens, contas,
cadastros pendentes, clientes e usuários. Não depende de cascades para classificar
o conjunto removido. Colisão ambígua de e-mail entre User e CustomerAccount válidos
na mesma empresa aborta com diagnóstico sem expor o e-mail. Tipo de outbox
desconhecido também aborta, em vez de adivinhar sua dependência.

Uma única instrução `DO` mantém limpeza, verificações e DDL atômicos. Locks
`ACCESS EXCLUSIVE` nas tabelas envolvidas exigem janela de manutenção e suspensão
de escritores/workers. Falha em qualquer etapa reverte inclusive exclusões já
executadas. Ao final, os seis `tenantId` recebem `NOT NULL`, as relações Prisma
passam a obrigatórias e o CHECK e as quatro FKs compostas existentes são validados.
Índices de unicidade, triggers e constraints anteriores são mantidos.

### Evidências e rollout

`tenant-remediation.integration.test.ts` executa quatro cenários em PostgreSQL
local descartável: histórico completo vazio, limpeza com preservação exata,
ambiguidade e falha tardia com rollback. O upgrade parte das 29 migrations reais,
insere dados legados e aplica 30–33 antes da remediação. Para testar corrupção que
as proteções anteriores já impedem, somente essas bases descartáveis recebem
referências inconsistentes com FKs recriadas `NOT VALID` e guards temporariamente
desativados/reabilitados **antes** da migration. A migration real não desativa guard algum.

Snapshots comparam integralmente dados válidos de duas empresas, relações,
sessões/tokens, histórico, timestamps e SLA; a única mudança permitida numa ordem
válida é limpar técnico opcional inválido. Os cenários de falha exigem snapshot
idêntico e nulabilidade original preservada. Os cenários bem-sucedidos verificam
os seis `NOT NULL`, rejeição de novas escritas nulas/cruzadas, índices e constraints.

O inventário inicial de `os_system_test` nesta etapa tinha um User válido, zero
registros nas outras cinco entidades e zero órfãos/dependentes órfãos. Somente
essa base de teste e bases temporárias protegidas receberam a migration. A base
de desenvolvimento não recebeu DDL/limpeza; produção não foi acessada.

Validação final em 27/10/2026: remediação 4/4, conjunto focado 101/101,
backend 567/567, frontend 25/25, Chromium 26/26 e inventário 3/3. Prisma
validate/generate, builds de backend/frontend, typechecks de backend/Prisma,
scripts/testes selecionados e E2E, lint disponível (frontend) e revisão de
whitespace passaram. A primeira execução completa identificou fixtures de
retenção sem tenant; foram corrigidas e a suíte completa repetida com sucesso.
As 34 migrations estão aplicadas em `os_system_test`, sem falha pendente ou
checksum divergente. Nenhuma base/diretório temporário de upgrade restou.
Após a limpeza normal das fixtures E2E, as seis tabelas estavam vazias, com
zero órfãos e zero dependentes órfãos; isso não é evidência de inventário de
produção. A preservação de dados válidos é demonstrada pelos snapshots dos
upgrades descartáveis, não pela base que as suítes limpam entre testes.

Antes de rollout real: inventário de todas as cadeias, aprovação do conjunto de
exclusão, backup verificável e plano de recuperação, janela coordenada e análise
de colisões que possam abortar o preflight. A exclusão é irreversível sem backup;
rollback de código não recupera dados. Não executar SQL gerado automaticamente
que remova FKs compostas mantidas manualmente e não inteiramente representadas
no schema Prisma. Esta validação local não certifica prontidão multiempresa.

## Limitações deliberadas

Esta fundação ainda não torna múltiplas empresas seguras para operação real:

- a política de exclusão e o rollout em ambientes reais ainda exigem inventário,
  backup e aprovação operacional; os seis `NOT NULL` foram validados localmente;
- colisões ambíguas exigem resolução explícita antes da migration;
- não há RLS tenant-aware. O RLS e a revogação de grants de `Tenant` servem
  apenas como defesa contra acesso direto pela Data API.

Até que órfãos e rollout real tenham tratamento validado, o comando
de provisionamento deve ser tratado como preparação administrativa, não como
certificação de prontidão para ativar múltiplas empresas em produção.
