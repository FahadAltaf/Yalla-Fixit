# modules

The browser-side service layer: one folder per feature, each holding the
functions that the pages and components call to talk to the portal's API
routes (`app/api/**`). No React components live here.

```
modules/
  amc-contracts/     AMC contracts, visits, call outs, quotations, payments, ...
  amc-platform/      AMC settings and platform data
  amc-submissions/   AMC proposals
  auth/              sign-in actions and auth calls
  clients/           the shared Clients module (AMC + Snagging)
  compliance/        manpower compliance
  finance/           Finance (ready to invoice, queries)
  permissions/       page permissions
  reporting/         reporting platform
  reports/           Reports pages
  roles/             roles
  scheduling/        scheduling board and attendance
  settings/          organisation settings
  snagging/          snagging jobs, quotations, catalogue
  todos/             Todos
  users/             users
```

Import a module's service file directly, for example:

```ts
import { clientsService } from "@/modules/clients/clients-service";
```

Where the code goes:

| What | Folder |
| --- | --- |
| Pages and API routes | `app/` |
| React components | `components/<feature>/` (see below) |
| Calls from the browser to the API | `modules/<feature>/` |
| Server logic, shared rules and helpers | `lib/` (`lib/server/` for server only) |
| React hooks / contexts | `hooks/`, `context/` |
| Database changes | `supabase/migrations/` |
| Tests | `tests/` |
| Hand-run tools (never deployed) | `scripts/` |
| Notes, plans, SQL for the user to run | `docs/` |

## components/

One folder per feature, matching the menu (reorganised 4 Dec 2026):

```
components/
  amc/               AMC proposals, configuration, documents, shared AMC parts
    contracts/       contracts, visits, call outs, payments, renewals, ...
  snagging/          snagging jobs, quotations, catalogue, reports
  scheduling/  compliance/  workforce/  finance/  reports/  reporting/
  clients/  todos/  notifications/  home/  quotations/  work-orders/
  users/  roles/  permissions/  settings/  auth/
  layout/            sidebar, header, menu
  shared/            parts used by several features (kaizen cards and states, client document shell)
  data-table/        the generic table, pager and toolbar pieces
  ui/                shadcn/ui primitives
```

A feature's own table columns and toolbars live in `components/<feature>/table/`.
