# Security Specification — Vagas em Maceió Firestore

## 1. Data Invariants
1. **Default Deny**: No Firestore document outside explicitly matched collections can be read or written.
2. **Gerente Privilege Isolation**: Only verified Google users matching the bootstrapped Gerente (`lucas.silva13275@gmail.com` with `email_verified == true`) or an entry in `/admins/{uid}` may publish/edit/delete `vagas`, `cursos`, `dicas`, `portalSettings`, `adminProfiles`, `collaborators`, `admins`, or approve/reject `pendingActions` and `depoimentos`.
3. **Atualizador Scope Confinement**: An Atualizador (`/collaborators/atualizador1` or `/collaborators/atualizador2` with `active == true`) can only create `pendingActions` with `status == 'pendente'` and `autorUid == request.auth.uid`, and create `depoimentos` with `aprovado == false`, `status == 'pendente'`, and `autorUid == request.auth.uid`. They cannot mutate published jobs, courses, tips, site settings, or self-approve items.
4. **Secret Isolation**: Passwords in `/adminSecrets/{profileId}` are strictly isolated from public reads and from other profiles; Atualizador 1 can only `get` `/adminSecrets/atualizador1` if their Google email is assigned there, and `allow list` is disabled (`false`).
5. **Depoimentos Public Filtering**: Public visitors can only read `depoimentos` where `aprovado == true && status == 'aprovado'`. Pending or rejected testimonials are invisible to public readers.
6. **Strict Access Counter Increment**: Public visitors can read `portalStats/accessCounter` and perform a strictly bounded `+1` increment update without overwriting or wiping stats; only Gerente can create or reset the counter.
7. **Schema & Size Hardening**: Every ID matches `^[a-zA-Z0-9_-]+$` (`<= 128` chars), every string has explicit `.size()` bounds, `createdAt`/`updatedAt` timestamps use `request.time`, and extra shadow fields are rejected via `keys().hasOnly(...)`.

## 2. The "Dirty Dozen" Attack Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated Job Creation**: Anonymous client attempts `create` on `/vagas/fake-vaga` -> DENIED (`isGerente()` false).
2. **Unverified Email Admin Spoof**: Authenticated user with `email: 'lucas.silva13275@gmail.com'` and `email_verified: false` attempts `update` on `/portalSettings/contatoSettings` -> DENIED (`isVerifiedUser()` requires `email_verified == true`).
3. **Atualizador Direct Job Publish**: Authorized Atualizador 1 tries to `create` `/vagas/vaga-bypass` directly instead of `/pendingActions` -> DENIED (`isGerente()` false).
4. **Atualizador Self-Approval in Pending**: Authorized Atualizador 1 submits `/pendingActions/pend-1` with `status: 'aprovado'` -> DENIED (`incoming().status == 'pendente'` enforced on create).
5. **Atualizador Cross-User Impersonation**: Authorized Atualizador 1 submits `/pendingActions/pend-2` with `autorUid: 'someone-else'` -> DENIED (`incoming().autorUid == request.auth.uid`).
6. **Atualizador Self-Approve Depoimento**: Authorized Atualizador 1 creates `/depoimentos/depo-1` with `aprovado: true, status: 'aprovado'` -> DENIED (only Gerente may set `aprovado == true`).
7. **Public Read of Pending Depoimento**: Public visitor executes `get` or unfiltered `list` on `/depoimentos` -> DENIED for pending/rejected docs (`resource.data.aprovado == true && resource.data.status == 'aprovado'`).
8. **Admin Secret Enumeration / Read**: Public user or Atualizador 1 attempts `get` on `/adminSecrets/gerente` or `list` on `/adminSecrets` -> DENIED.
9. **Shadow Field Injection (Role Escalation)**: Any writer injects `isAdmin: true` or `extraField: 1` into `/vagas/{id}`, `/depoimentos/{id}`, or `/pendingActions/{id}` -> DENIED (`keys().hasOnly(...)`).
10. **ID Poisoning**: Client writes to `/vagas/` with an ID containing invalid characters or `> 128` chars -> DENIED (`isValidId()`).
11. **Counter Manipulation / Reset by Visitor**: Unauthenticated visitor updates `/portalStats/accessCounter` setting `totalAcessos: 999999` or `totalAcessos: 0` -> DENIED (`incoming().totalAcessos == existing().totalAcessos + 1`).
12. **Client Timestamp Forgery**: Writer passes a forged past/future `updatedAt` timestamp instead of server `request.time` -> DENIED (`incoming().updatedAt == request.time`).
