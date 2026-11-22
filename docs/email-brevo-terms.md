# Brevo terms decision

Date: 2026-10-23

The owner chose the paid Starter plan and one Brevo account for the hub's client-site mail.

The plan is Starter. The send quota is monthly: the hourly account sync reads the plan type and the plan's send credits, stores the tier, and sets the monthly limit from those credits. It does not read a terms date from the account response. When `brevo.termsConfirmedAt` is still empty, the sync writes this date once.

An unknown plan type stays `unknown`. Campaigns stay off until the tier is a known paid plan (`plan_unknown`).

Residual risk: if Brevo refuses this account for client mail, that mail moves to a second account (`brevo.accounts.client`). That second account is not built.
