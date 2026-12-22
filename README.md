# Firebase Studio

This is a NextJS starter in Firebase Studio.

To get started, take a look at src/app/page.tsx.

## Database setup

Set `POSTGRES_URL` or `DATABASE_URL` in the environment (or `.env.local`), then run:

```bash
npm run db:migrate
npm run db:seed
```

The migration applies `src/db/schema.sql`. The idempotent seed adds the default
reference data from the app's mock catalog; it does not create employee accounts.
To check the script wiring and SQL-file presence without connecting to a database,
append `-- --check` to the corresponding npm command.
