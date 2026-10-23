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

## Limitações deliberadas

Esta fundação ainda não torna múltiplas empresas seguras para operação real:

- serviços operacionais, relatórios, eventos, notas e fila SLA ainda não aplicam
  isolamento completo por tenant; autenticar em uma empresa não isola seus dados;
- escritas operacionais podem continuar com `tenantId` nulo;
- e-mails de `User`, `CustomerAccount` e cadastros pendentes continuam com as
  restrições globais atuais;
- `Customer.document` continua globalmente único;
- registros históricos órfãos continuam exigindo tratamento explícito;
- não há RLS tenant-aware. O RLS e a revogação de grants de `Tenant` servem
  apenas como defesa contra acesso direto pela Data API.

Até que os blocos seguintes completem cadastro, propagação e filtros, o
comando de provisionamento deve ser tratado como preparação administrativa, não
como ativação de uma nova empresa em produção.
