# GeoPro Labs — Proposed First 90 Days

**Chuan Chen · 29 September 2026**

This proposal assumes that the first week of orientation has been completed, as requested in the job post. It is based on the role description and public product information, not access to internal analytics or hands-on testing of the apps. The order of work would be agreed with the founder and developer within the advertised 15–25 hours per week.

## The operating objective

Keep all three existing products running reliably while selecting and evaluating one focused improvement. Use the current Amplitude, BigQuery and Linear workflow. The first priority should follow merchant impact, revenue risk, evidence and engineering effort; platform deadlines and urgent merchant issues can change the order.

## Days 8–30: confirm the baseline and choose a priority

**Portfolio view.** Agree a compact weekly view of activation, paying merchants, retention, revenue and support. Document definitions, data sources and gaps. Keep merchant cohorts and observation windows consistent; distinguish gross cancellations from net merchant movement, and realized recurring revenue from new subscriptions or one-time charges. Baselines and targets require internal data.

**Define activation around the merchant's intended outcome.** These are proposed definitions to validate, not claims about existing tracking:

| App | Candidate first-value definition | Questions before using it |
|---|---|---|
| Geo:Pro | The app is enabled on the active theme and a configured rule produces the intended storefront or market outcome | Does the merchant want an automatic redirect, a suggestion or access blocking? How do theme changes and session state affect verification? |
| Easy Lockdown | The first intended access rule is enabled and verified with both an allowed customer and a denied visitor | Which content and customer group should be restricted? Does the denied visitor see the intended outcome? How is a successful check evidenced? |
| TrackiPal | The first eligible tracking update is successfully synced to PayPal | Which orders qualify? What distinguishes pending, missing information, failure and confirmed sync? What is the documented versus observed delay? |

Use support tickets and merchant conversations to understand where people actually need help. The denominator must match the workflow: for example, merchants eligible to configure a rule or sync an order, not every installation regardless of intent or order availability. A saved setting alone is not proof that the merchant received value.

**A specific public observation to verify.** TrackiPal's price page describes order-volume tiers, while the FAQ refers to Basic, Premium and Advanced plans. Confirm the real billing configuration and whether either document needs updating before changing content. This observation does not establish incorrect billing, user confusion or lost conversions.

**Day-to-day operations.** Review existing support escalation ownership, releases, advertising responsibilities, App Store rankings and platform notices with their current owners. Check each app's actual API/webhook versions and Built for Shopify status in the authorized dashboard. Public information does not show that any app is overdue or failing a requirement.

**Decision by day 30.** Select one priority with the founder and developer, with an explicit reason, expected effort and acceptance criteria. An onboarding change, a recurrent support issue or a feature gap are candidates; none is predetermined. Address a verified, low-effort documentation discrepancy promptly if the team agrees, rather than waiting for a phase boundary.

**Reviewable outputs:** an agreed baseline and metric definitions; a current list of operational owners and deadlines; one selected improvement in Linear; a short record of the evidence and trade-offs.

## Days 31–60: deliver and evaluate that improvement

For the chosen change, write a short specification with target merchants, baseline, expected mechanism, acceptance checks, engineering/test owners, rollout approach and rollback conditions. Match the release size to the team's capacity while maintaining all three apps.

For example, if the data points to setup verification, test a small change that helps merchants confirm the intended result. The QA owner would check both successful and unintended flows. The proposal does not presume that a new setup wizard is needed or missing.

Compare comparable cohorts over a suitable observation window and include merchant feedback. If traffic is too low for a meaningful A/B test, say so; use a staged rollout and qualitative evidence without calling a before/after change causal proof. Report the limits as well as the result.

**Easy Lockdown pricing decision.** The job post identifies usage-based pricing as an intended direction; the public store page currently lists a $9/month Premium plan. Review actual use, value delivered, current bills, support costs and retention before recommending a meter or tier. Simulate the effect on existing merchants, consider predictable bills and migration options, and agree communication and rollback with the founder. Geo:Pro's visitor-based pricing can inform questions, but does not prove the same meter fits access control.

Pricing analysis is a decision input. It is not an additional promise to launch a pricing migration alongside the chosen product experiment within this phase. If it becomes the priority, adjust the other work accordingly.

**Reviewable outputs:** one scoped change implemented and checked, subject to agreed capacity; a record of rollout evidence and merchant feedback; a pricing decision brief if prioritized. Business uplift is a hypothesis to measure, not a promised percentage.

## Days 61–90: decide what to keep and what comes next

Review the change with the founder and team: what improved, what did not, what evidence is still missing, and whether to keep, adjust or undo it. Update documentation and support guidance to match the behavior actually shipped.

Set the next quarter's priority using the results, support signals, merchant needs and engineering capacity. Include platform maintenance and operational obligations. Keep the scope of the next improvement explicit rather than expanding the roadmap to fill the available hours.

**Reviewable outputs:** a decision on the first change; a concise record of outcomes and limits; an agreed next-quarter priority with owners and maintenance needs.

## A practical weekly rhythm

- Maintain the existing Linear backlog with one owner and acceptance criteria for each active item.
- Send a short asynchronous update: what changed, what is blocked, what was learned, and what decision is needed.
- Meet the founder weekly during the initial alignment period, as described in the role; adjust the rhythm as context and trust build.
- Review support escalations and contractor responsibilities, including advertising and App Store rankings. Do not attribute ranking or advertising changes to product work without evidence.
- Reserve capacity for releases, merchant escalations and platform changes; reduce experimental scope when these need attention.
- Use AI to organize feedback and draft analysis under the company's approved data-handling rules, then verify sources and own the decisions.

## Public sources and scope

Read on 29 September 2026:

1. [Role and application instructions](https://weworkremotely.com/remote-jobs/geopro-labs-inc-head-of-operations-shopify-app-portfolio).
2. [Geo:Pro installation](https://help.geoproapp.com/en/article/how-to-install-geopro-1590987/) and [testing guide](https://help.geoproapp.com/en/article/how-to-test-your-settings-1difjxn/).
3. [Geo:Pro pricing](https://geoproapp.com/pricing).
4. [Easy Lockdown Shopify listing](https://apps.shopify.com/easylockdown) and [access-rule guide](https://help.easylockdownapp.com/en-us/article/how-to-lock-your-store-content-ytijd2/).
5. [TrackiPal pricing](https://www.trackipal.com/pricing), [FAQ](https://www.trackipal.com/trackipal-faq), and [Shopify listing](https://apps.shopify.com/trackipal).
6. [Built for Shopify](https://shopify.dev/docs/apps/launch/built-for-shopify) and [Shopify API versioning](https://shopify.dev/docs/api/usage/versioning).

Public documentation can lag the product. The proposed measures and interventions require the team's confirmation and authorized access. No store was created, app installed or customer system accessed for this application preparation.
