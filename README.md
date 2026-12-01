# Eventive live dashboard

- `docs/index.html`: the page, published by GitHub Pages. Built by the vault's
  `01-Projects/Eventive Improvements/Sales to Ops Workflow/_build/build_live_dashboard_mockup.py --live`.
- `supabase/functions/dash-sync`: receives Trello webhooks, re-reads the card from Trello, saves it.
- `supabase/migrations/001_dashboard.sql`: tables, read lock (signed in + app code), Realtime.

No secrets in this folder. The Trello key and token live as Supabase function secrets.
