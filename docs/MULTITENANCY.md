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

## Limitações deliberadas

Esta fundação ainda não torna múltiplas empresas seguras para operação real:

- autenticação, autorização, serviços, relatórios e fila SLA ainda não aplicam
  contexto ou filtro por tenant;
- as escritas existentes podem continuar com `tenantId` nulo;
- e-mails de `User`, `CustomerAccount` e cadastros pendentes continuam com as
  restrições globais atuais;
- `Customer.document` continua globalmente único;
- ainda não existem rotas públicas baseadas no slug da empresa;
- não há RLS tenant-aware. O RLS e a revogação de grants de `Tenant` servem
  apenas como defesa contra acesso direto pela Data API.

Até que os blocos seguintes implementem contexto, propagação e filtros, o
comando de provisionamento deve ser tratado como preparação administrativa, não
como ativação de uma nova empresa em produção.
