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
| React components | `components/` |
| Calls from the browser to the API | `modules/<feature>/` |
| Server logic, shared rules and helpers | `lib/` (`lib/server/` for server only) |
| React hooks / contexts | `hooks/`, `context/` |
| Database changes | `supabase/migrations/` |
| Tests | `tests/` |
| Hand-run tools (never deployed) | `scripts/` |
| Notes, plans, SQL for the user to run | `docs/` |
