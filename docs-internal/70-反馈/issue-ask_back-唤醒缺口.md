# ask_back from a member queues the question but never opens a turn for the caller, leaving the member blocked

## What happened?

ds-bot 0.4.3 desktop (bundled DSH 0.2.2-rc.5) on Windows 11, admin-mode group with one admin (Main Bot), five member bots and one user.

The admin delegated a read-and-verify task to a member with `delegate_work`. The member finished the work and called `ask_back` to ask for acceptance, stating it would wait for the answer before ending its turn.

Nothing arrived for the admin: no turn was opened, no "[Work #W… · … asks before continuing]" message, nothing in the group. The member stayed suspended.

Only after the **user** typed a message in the group did the admin get a turn. Calling `answer_work` with no `work_id` then returned:

```
Error: Multiple works need your answer (#rw_call_…, #rw_call_…); pass work_id.
```

Two pending asks had accumulated from two different members, roughly an hour apart, and neither had ever surfaced as a turn. So the questions are persisted and reachable — what is missing is the wake.

## Steps to reproduce

1. Admin-mode group on ds-bot 0.4.3 with at least one member bot.
2. Admin calls `delegate_work(to: "<member>", goal: "<any task>")`.
3. The member calls `ask_back(question: "<anything>")` before finishing its turn.
4. Observe: the member's turn suspends, and the admin session receives no turn and no message.
5. Send any message in the group from the user account.
6. The admin now gets a turn; `answer_work` without `work_id` reports one or more pending works.

## Diagnostics

- Two independent `ask_back` questions from two different members, queued about an hour apart; neither woke the admin.
- While the admin ran a `group_goal`, the same session received `<group_goal status="active">` blocks only bundled with user messages; a stage advanced to `reported` without waking the admin. That may be the same missing wake as #2652's parked-goal path, but here the goal never parked.
- `answer_work` with no `work_id` enumerates the queued works, so persistence and lookup work. The gap is that a work entering "asks before continuing" does not open a turn for the Bot that must answer it.
- Expected: the documented `ask_back` / `answer_work` pair should notify the caller, otherwise a member blocks indefinitely and the admin only finds out when the user happens to type.
- Related: #2652 (a parked goal goes quiet), #2672 (bot-authored `@Name` is display-only). This is distinct — the question is stored, not dropped; it just never wakes anyone.