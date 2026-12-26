# C1 — Liftworks in Claude (connector)

Claude can now read your Liftworks account and add food to it, from any chat on the Claude app, claude.ai, Claude desktop or Claude Code. It runs on your Claude plan, so it costs no API credit. It is the first piece of the founder's 2026-12-22 direction: food, workouts and health going to Claude, then a laptop dashboard on top.

## What it does

The connector is a remote MCP server at `/api/mcp` on the live site. Claude signs in to it with your app account. Every read and write then goes through that account's own row-level security, the same rules the phone's sync uses, so it can only ever see your rows.

| Tool | What Claude gets |
|---|---|
| `get_summary` | The app's read of today: latest and average weight, rate per week (kg first), goal, maintenance, targets, food, strength and sleep, the verdict and flags, the top Spotted findings, today's food so far and the last 7 days |
| `get_days` | Up to 31 days in full: weigh-in, each food entry with its id, sleep, steps, active calories, workouts with sets, and Apple Health workouts |
| `get_workouts` | Logged workouts, newest first, every set |
| `get_history` | The Progress timeline over 1M, 3M, 6M or everything: weekly columns (average weight, calories against maintenance and target, protein, hard sets, the main lifts' best estimated 1RM, sleep, HRV, resting heart rate), a summary, and one row per day |
| `log_food` | Adds food entries (one per food, with its macros) |
| `edit_food` | Changes an entry's name, amount, calories, macros, date or time |
| `log_weight` | A weigh-in (kg or lb). One manual weigh-in a day, as on the phone: a second replaces it |
| `log_sleep` | A night's sleep, dated the morning you woke up. One manual night a day |
| `log_waist` | A waist reading in cm. One a day |
| `set_day` | Marks a day's food log complete, partial or fasting, sets its real calorie total, or adds a note |
| `log_workout` | A session, set by set, in your unit. Lifts you've logged before keep their names, so the app reads them as the same lift |
| `delete_entry` | Removes one food entry, weigh-in, night, waist reading or workout by id, after asking you |

Goals, targets and the profile are changed in the app: they go through its planning rules. Weigh-ins and nights from Apple Health can't be changed or deleted from Claude, because the next Health import would bring them back.

Everything Claude writes reaches the phone on its next sync. Weigh-ins, sleep, waist and food are separate records, so they never clash with the phone. The workout log and day settings sync as one block each: if you changed one of them on the phone in the last couple of minutes and the app hadn't synced yet, the phone's copy wins and Claude's change is dropped. The phone's own data is never lost that way.

The numbers come from the app's own engines, run on the server over your synced data. A test checks that the server's analysis matches the phone's for the same history. Claude is told to treat them as strong evidence but to think for itself: check them against the raw log and each other, say when they don't add up, and keep the app's numbers and its own working apart (the founder's call, 2026-12-24).

Your data only reaches the connector once the phone has synced it, so you need to be signed in on the phone with sync on (Profile → Account). `dataSyncedAt` in each answer says how fresh it is.

## Set up (founder, once, about 10 minutes)

Steps 1 to 4 were done on 2026-12-24. Steps 5 and 6 are left.

1. **Supabase → Authentication → OAuth Server.** Turn on the OAuth 2.1 server (beta, available on the Free plan). Set **Authorization path** to `/oauth/consent`. Turn on **Dynamic client registration**: Claude registers itself the first time it connects.
2. **Supabase → Authentication → URL Configuration.** Check that **Site URL** is the live site, `https://gym-app-eta-nine.vercel.app` (or your domain). Supabase sends the sign-in to Site URL + `/oauth/consent`.
3. **Deploy.** Merge this branch into `main`; Vercel deploys it.
4. **Check the discovery page** opens: `https://gym-app-eta-nine.vercel.app/.well-known/oauth-protected-resource/api/mcp` should show JSON naming your Supabase project.
5. **Claude → Settings → Connectors → Add custom connector.** Name it Liftworks and use the URL `https://gym-app-eta-nine.vercel.app/api/mcp`. Press Connect. A page opens: sign in with your app email and the 6-digit code, then press **Allow**. Connectors you add on claude.ai also show up in the Claude iPhone app.
6. Ask Claude "how's my cut going?" or "log a pint of Peroni". The first time it uses each tool, Claude asks whether it may.

The consent page names the app asking and the site it returns you to (claude.ai for Claude). With dynamic registration on, anyone can register an app, so only press Allow on a page you reached from Claude yourself.

To disconnect, remove the connector in Claude's settings. To cut every connection off at once, turn the OAuth server off in Supabase.

## Laptop dashboard

`artifacts/liftworks-dashboard/index.html` is a Claude artifact (a page on claude.ai, private to you) that reads the connector live and lays your numbers out wide:

- the verdict, the key figures and the weight chart (weigh-ins, the average, the goal line)
- what the app spotted
- today's food against target, and the last 7 days
- calories against maintenance and target, and protein
- training: hard sets a week, each main lift's best estimated 1RM, recent sessions
- sleep, plus HRV and resting heart rate when the watch sends them

A side panel asks Claude about what's on the page, with the same numbers and the connector's instructions to think for itself. That runs on your Claude plan.

It calls `get_summary`, `get_history` and `get_workouts` with your own connector sign-in, through the artifact's `mcp` capability, and `sample` for the questions. In the Claude desktop app it can be installed as a Mac app ("Install as app"). It holds no data itself: every number comes from the connector when you open it, and a cached read shows first.

To change it, edit the HTML and republish the same artifact. For a local look with made-up data, build `preview.html` beside it from `exampleScenario` and open it in the browser pane. The preview file is gitignored.

## Notes

- **Your signing key is already the right kind.** The project's JWT key is ES256 (asymmetric), so token checks happen on the server with no extra call to Supabase.
- **Health data.** The route never logs a value (CLAUDE.md rule 10). What you ask Claude, and what the tools return, are in your Claude chats like anything else you tell it.
- **Accounts.** The consent page signs in existing accounts only, and signing in there never turns sync on for that browser.
- **Not covered yet.** Logging weight, sleep or workouts through Claude (the phone and Apple Health do those), and anything from Health Auto Export rows the phone hasn't pulled yet.
