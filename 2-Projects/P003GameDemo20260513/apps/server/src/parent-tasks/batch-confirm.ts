import { createHash } from 'node:crypto';
import type { Rule } from './rules.js';
import { invalid, TaskError, type TaskScope } from './scope.js';
import type { TaskStore } from './store.js';

type PendingReward = Pick<Rule, 'template' | 'goal_minutes' | 'required_days'> & {
  task_id: string; occurrence_id: string; amount: number; period_start_ms: number; period_end_ms: number;
};

function pendingRewards(store: TaskStore, scope: TaskScope) {
  // Read every eligible period, including earlier periods outside the first page.
  return store.db.prepare(`SELECT task_id, occurrence_id, json_extract(config, '$.reward_coins') AS amount,
    json_extract(config, '$.template') AS template, json_extract(config, '$.goal_minutes') AS goal_minutes,
    json_extract(config, '$.required_days') AS required_days, start_ms AS period_start_ms, end_ms AS period_end_ms
    FROM pt_occurrence WHERE scope_key=? AND state='awaiting_confirmation' AND settlement_id IS NULL
    ORDER BY start_ms, occurrence_id`).all(scope.key) as PendingReward[];
}

function summarize(scope: TaskScope, rewards: PendingReward[]) {
  const preview_token = createHash('sha256').update(JSON.stringify([scope.key, rewards])).digest('hex');
  return { preview_token, count: rewards.length, total_coins: rewards.reduce((sum, reward) => sum + reward.amount, 0) };
}

export function previewAllRewards(store: TaskStore, scope: TaskScope, body: Record<string, unknown>) {
  if (Object.keys(body).length) throw invalid('unexpected_confirmation_fields');
  const items = pendingRewards(store, scope);
  return { ...summarize(scope, items), items };
}

/** The route holds the same write transaction as single confirmation through this entire call. */
export function confirmAllRewards(store: TaskStore, scope: TaskScope, body: Record<string, unknown>) {
  const { preview_token } = body;
  if (Object.keys(body).length !== 1 || typeof preview_token !== 'string' || !/^[0-9a-f]{64}$/.test(preview_token)) {
    throw invalid('invalid_confirmation_preview');
  }
  const rewards = pendingRewards(store, scope);
  const summary = summarize(scope, rewards);
  if (summary.preview_token !== preview_token) throw new TaskError(409, 'state_conflict', 'confirmation_preview_changed');
  if (!summary.count) throw new TaskError(409, 'state_conflict', 'no_pending_rewards');
  const items = rewards.map(reward => store.authorizeReward(scope, reward.task_id, reward.occurrence_id));
  return { count: summary.count, total_coins: summary.total_coins, items };
}
