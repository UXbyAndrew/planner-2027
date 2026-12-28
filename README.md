# planner-2027

A winter planner in one page: https://uxbyandrew.github.io/planner-2027/

It works from the browser it is open in. Signing in under Settings → Sync keeps a private copy in Supabase, so every device shows the same planner.

## Letting Jarvis in

Make a key in Settings → Jarvis, one per computer. It can read and change tasks, habits, goals, water and focus time. It can never open the journal. Removing the key in Settings stops it at once.

Claude Code, on Mac or PC:

```bash
claude mcp add --transport http --scope user planner https://hqemwbddjzinfsfskupt.supabase.co/functions/v1/planner --header "Authorization: Bearer YOUR_KEY"
```

Anything else that can make a web request (`get_day` can be any action listed in `supabase/functions/planner/index.ts`):

```bash
curl -X POST https://hqemwbddjzinfsfskupt.supabase.co/functions/v1/planner/get_day -H "Authorization: Bearer YOUR_KEY" -d '{}'
```

Keep keys out of this repo: it is public.

## What is where

- `index.html`: the whole planner, sync included
- `supabase/migrations`: the database
- `supabase/functions/planner`: Jarvis's way in (MCP and plain JSON)
