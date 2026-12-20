# Role-Based Access Control (RBAC) Matrix

**Source:** PMS-SRS-001 Section 2 & `FR-003`–`FR-006`, `NFR-010`.  
Authorization is **least-privilege by default** and evaluated server-side **per active property** on every read, write, export, and admin action.

## Role Definitions

| Role Code | Name | Summary | MFA Required (`FR-006`) |
| :--- | :--- | :--- | :--- |
| `owner_admin` | Owner / Admin | Full property control, settings, staff lifecycle, oversight | **Yes** |
| `manager` | Manager | Operations supervision, approvals, readiness, night close | Recommended |
| `front_desk` | Front Desk | Reservations, arrivals, departures, room moves, authorized payments | Optional |
| `housekeeping` | Housekeeping (HK) | Assigned cleaning tasks and approved cleanliness status updates only | Optional |
| `finance` | Finance | Folios, payment reconciliation, financial reports & exports | Recommended |
| `platform_support` | Platform Support | Time-bounded, authorized, fully audited support access only | **Yes** |

## Permission Catalog

`Yes` = Granted by default · `Delegable` (`*` in SRS) = Denied by default; requires an explicit per-membership grant in `membership_permission_grants` (audited) · `No` = Denied (not delegable via ordinary role grant).

| Permission Key | Description | `owner_admin` | `manager` | `front_desk` | `housekeeping` | `finance` |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| `dashboard.view.full` | Full operational + financial dashboard | Yes | Yes | No | No | No |
| `dashboard.view.ops` | Operational queues & room counts | Yes | Yes | Yes | No | No |
| `dashboard.view.tasks` | Own cleaning tasks summary | Yes | Yes | No | Yes | No |
| `dashboard.view.finance` | Revenue, balances & reconciliation summary | Yes | Yes | No | No | Yes |
| `reports.view.ops` | Arrivals, departures, occupancy, HK reports | Yes | Yes | Yes | No | No |
| `reports.view.finance` | Daily revenue, ADR, RevPAR, balances, night audit | Yes | Yes | No | No | Yes |
| `users.manage` | Invite, activate, deactivate users & roles | Yes | Delegable | No | No | No |
| `property.settings.manage` | Property profile, policies, taxes, room setup, rates | Yes | Delegable | No | No | No |
| `inventory.read` | View room types, rooms, rates, availability | Yes | Yes | Yes | No | Yes |
| `rooms.status.read` | View room occupancy/cleanliness/OOO statuses | Yes | Yes | Yes | Yes | Yes |
| `rooms.cleanliness.update` | Mark rooms cleaning/clean (inspected if granted) | Yes | Yes | No | Yes | No |
| `rooms.inspect` | Mark clean rooms inspected or reject to dirty | Yes | Yes | No | Delegable | No |
| `rooms.ooo.manage` | Create/resolve maintenance issues & OOO blocks | Yes | Yes | No | No | No |
| `maintenance.issue.create` | Log a room maintenance issue (`FR-045`) | Yes | Yes | Yes | Yes | No |
| `reservations.read` | View reservations & calendar | Yes | Yes | Yes | No | Yes |
| `reservations.write` | Create, modify, cancel, no-show, walk-in | Yes | Yes | Yes | No | No |
| `reservations.rate_override` | Override quoted rate / apply discount (`FR-017`) | Yes | Yes | Delegable | No | No |
| `frontdesk.operate` | Assign room, check-in, transfer, check-out | Yes | Yes | Yes | No | No |
| `frontdesk.exception` | Early check-in / missing deposit / readiness override (`FR-033`) | Yes | Yes | Delegable | No | No |
| `stays.reopen` | Reopen checked-out stay (`FR-037`) | Yes | Yes | No | No | No |
| `guests.read.full` | Full guest profile & contact details | Yes | Yes | Yes | No | No |
| `guests.read.limited` | Minimal guest identifier for task/financial context | Yes | Yes | Yes | Yes | Yes |
| `guests.write` | Create/edit guest profiles | Yes | Yes | Yes | No | No |
| `guests.merge` | Merge duplicate guest profiles (`FR-028`) | Yes | Yes | No | No | No |
| `folios.read` | View guest folios & invoices | Yes | Yes | Yes | No | Yes |
| `charges.post` | Post manual charges & record external payments | Yes | Yes | Delegable | No | Yes |
| `finance.adjust` | Refunds, voids, reversals & compensating adjustments | Yes | Delegable | Delegable | No | Delegable |
| `night_audit.preview` | Preview night audit exceptions & pending charges | Yes | Yes | No | No | Delegable |
| `night_audit.close` | Close business date & advance accounting day | Yes | Yes | Delegable | No | Delegable |
| `exports.download` | Export reports to CSV / printable formats | Yes | Yes | Delegable | No | Delegable |
| `audit.read` | View property audit trail | Yes | Yes | No | No | Yes |

## Guardrails

1. **No cross-property fallback:** A user with `owner_admin` in Property A has **zero** permissions in Property B unless they hold an active membership in Property B.
2. **Audit every delegated grant & sensitive action:** Granting or revoking a `*` permission, performing an override, posting a refund/adjustment, or closing a business date writes an immutable record to `audit_events`.
3. **HK privacy minimization (`NFR-012`):** Housekeeping never sees payment details, folio balances, email/phone, or unrelated guest data.
4. **Platform support:** Access is denied unless a time-bounded `support_access_grants` record is active (`expires_at > now()`, `revoked_at IS NULL`) with an explicit reason and owner approval.
