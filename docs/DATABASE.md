# Database Reference

This document explains the canonical BrandBlitz schema, the current table relationships, and the ownership rules used by contributors and auditors.

![Database ER Diagram](./db/er.svg)

## Overview

- `init.sql` is a bootstrap script for fresh PostgreSQL instances.
- `apps/api/migrations/00000-initial.sql` is the baseline schema snapshot.
- `apps/api/migrations/` contains forward migrations plus optional rollback files.
- `docs/db/er.svg` is auto-generated from the live schema.
- `pnpm docs:db` regenerates the ER diagram from `DATABASE_URL` or the default local dev database.
- CI validates that `docs/db/er.svg` is fresh for each change to `init.sql`, the API migrations, or docs.

## Conventions

- Every table includes `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` and `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
- A shared trigger function updates `updated_at` on every row change.
- `init.sql` should remain a thin bootstrap wrapper.
- `apps/api/migrations/` should be the source of truth for schema evolution.

## Domain ownership

| Table                  | Ownership             |
| ---------------------- | --------------------- |
| `users`                | identity / auth       |
| `brands`               | brand management      |
| `challenges`           | challenge lifecycle   |
| `challenge_questions`  | challenge content     |
| `game_sessions`        | gameplay state        |
| `session_round_scores` | gameplay scoring      |
| `payouts`              | settlement / finance  |
| `fraud_flags`          | anti-cheat / risk     |
| `league_assignments`   | ranking / leaderboard |
| `user_badges`          | achievements          |
| `referrals`            | growth / referral     |
| `referral_payouts`     | growth / referral     |

## Soft delete and retention

- `brands.deleted_at` is currently the only soft-delete marker in the schema.
- No other table implements application-level soft deletes today.
- There is no schema-level automatic retention policy in this repo; row retention is currently indefinite unless additional cleanup logic is added.

---

## users

- Purpose: player identity, authentication, profile, and leaderboard metadata.
- Key columns
  - `id`: PK
  - `email`: unique
  - `google_id`: unique
  - `username`: unique
  - `phone_hash`: unique
  - `embedded_wallet_address`: optional wallet address used when a user has an embedded wallet instead of a Stellar address
  - `referral_code`: unique 6-character invite code
  - `role`: `player` / `brand` / `admin`
  - `league`: enforced to `bronze`, `silver`, or `gold`
  - `total_score`, `total_earned_usdc`, `challenges_played`
- Indexes
  - `idx_users_email`
  - `idx_users_google_id`
  - `idx_users_phone_hash`
  - `idx_users_total_score`
  - `idx_users_league`
- FK semantics: none.
- Soft delete: none.
- Retention: indefinite; retains user account and scoring history.
- Domain owner: identity / auth.

## brands

- Purpose: brand metadata and ownership for challenge creation.
- Key columns
  - `id`: PK
  - `owner_user_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `name`, `tagline`, `brand_story`, brand image URLs
  - `deleted_at`: soft-delete marker
- Indexes
  - `idx_brands_owner_user_id`
  - `idx_brands_deleted_at`
- FK semantics: brand owner is removed when the owning user is deleted.
- Soft delete: `deleted_at` indicates a removed brand without deleting rows.
- Retention: soft-deleted brands remain in the database until manual purge.
- Domain owner: brand management.

## challenges

- Purpose: challenge lifecycle, deposit tracking, and payout state.
- Key columns
  - `id`: PK
  - `brand_id`: FK to `brands(id)` with `ON DELETE CASCADE`
  - `challenge_id`: unique external identifier
  - `status`: enum including `pending_deposit`, `active`, `ended`, `settled`, `payout_failed`, `cancelled`
  - `pool_amount_usdc`, deposit metadata, `participant_count`
  - `deposit_memo`: unique
  - `deposit_tx_hash`: unique
- Indexes
  - `idx_challenges_brand_id`
  - `idx_challenges_status`
  - `idx_challenges_ends_at`
  - `idx_challenges_challenge_id`
  - `idx_challenges_deposit_memo`
- FK semantics: challenges are removed when the owning brand is deleted.
- Soft delete: none.
- Retention: retains challenge history and deposit state permanently.
- Domain owner: challenge lifecycle.

## challenge_questions

- Purpose: server-side challenge question storage.
- Key columns
  - `id`: PK
  - `challenge_id`: FK to `challenges(id)` with `ON DELETE CASCADE`
  - `round`: `1`, `2`, or `3`
  - `question_type`, `prompt_type`, `question_text`
  - `option_a` .. `option_d`, `correct_option`
- Indexes
  - `idx_challenge_questions_challenge`
- Constraints
  - `UNIQUE (challenge_id, round)` ensures exactly one question per challenge round.
- FK semantics: questions are removed when their challenge is removed.
- Soft delete: none.
- Retention: retains questions linked to published challenges.
- Domain owner: challenge content.

## game_sessions

- Purpose: records gameplay progress for each participant in a challenge.
- Key columns
  - `id`: PK
  - `user_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `challenge_id`: FK to `challenges(id)` with `ON DELETE CASCADE`
  - `status`: enum `warmup`, `active`, `completed`, `flagged`
  - `device_id`, `ip_address`, timing and score fields for each round
  - `total_score`, `rank`, `flagged`, `flag_reasons`, `fraud_flags`
- Indexes
  - `idx_game_sessions_challenge_id`
  - `idx_game_sessions_user_id`
  - `idx_game_sessions_status`
  - `idx_game_sessions_total_score` (`challenge_id`, `total_score DESC NULLS LAST`) for leaderboard ordering
- Constraints
  - `UNIQUE (user_id, challenge_id)` prevents duplicate sessions for the same user and challenge.
- FK semantics: sessions are removed if either the user or challenge is deleted.
- Soft delete: none.
- Retention: session history is retained; completed scores are used for leaderboard ordering.
- Domain owner: gameplay state.

## session_round_scores

- Purpose: store per-round scores for a session.
- Key columns
  - `id`: PK
  - `session_id`: FK to `game_sessions(id)` with `ON DELETE CASCADE`
  - `round`: `1`, `2`, or `3`
  - `score`
- Constraints
  - `UNIQUE (session_id, round)` ensures one score record per round.
- Indexes
  - `idx_session_round_scores_session_id`
- FK semantics: score rows are removed when the parent session is deleted.
- Soft delete: none.
- Retention: matched to the lifetime of `game_sessions`.
- Domain owner: gameplay scoring.

## payouts

- Purpose: track settled and pending payouts to winners.
- Key columns
  - `id`: PK
  - `challenge_id`: FK to `challenges(id)` with `ON DELETE CASCADE`
  - `user_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `session_id`: FK to `game_sessions(id)` with `ON DELETE CASCADE`
  - `amount_usdc`, `status`, `tx_hash`, `error_message`
- Constraints
  - `UNIQUE (challenge_id, user_id)` prevents duplicate payout rows for the same challenge and user.
- Indexes
  - `idx_payouts_challenge_id`
  - `idx_payouts_user_id`
  - `idx_payouts_status`
- FK semantics: payouts are removed when the related challenge, user, or session is removed.
- Soft delete: none.
- Retention: payout records are retained for audit and reconciliation.
- Domain owner: settlement / finance.

## fraud_flags

- Purpose: anti-cheat flags aggregated per session.
- Key columns
  - `id`: PK
  - `session_id`: FK to `game_sessions(id)` with `ON DELETE CASCADE`
  - `user_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `flag_type`: type of fraud flag
  - `details`: JSONB with additional metadata
- Constraints
  - `UNIQUE (session_id, flag_type)` enforces one flag type per session.
- Indexes
  - `idx_fraud_flags_user_id`
  - `idx_fraud_flags_session_id`
- FK semantics: flags are removed when the session or user is deleted.
- Soft delete: none.
- Retention: retains fraud state as long as the session data exists.
- Domain owner: anti-cheat / risk.

## league_assignments

- Purpose: weekly ranking and promotion/demotion state.
- Key columns
  - `id`: PK
  - `user_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `league`: `bronze` / `silver` / `gold`
  - `group_id`, `week_start`, `weekly_points`
  - `promoted`, `demoted`
- Constraints
  - `UNIQUE (user_id, week_start)` ensures one assignment per user per week.
- Indexes
  - `idx_league_assignments_week`
- FK semantics: assignments are removed when the user is removed.
- Soft delete: none.
- Retention: weekly league history is retained indefinitely.
- Domain owner: ranking / leaderboard.

## user_badges

- Purpose: track achievement badges awarded to users.
- Key columns
  - `id`: PK
  - `user_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `badge_slug`
  - `awarded_at`
- Constraints
  - `UNIQUE (user_id, badge_slug)` prevents duplicate badges.
- Indexes
  - `idx_user_badges_user_id`
- FK semantics: badges are removed when the user is removed.
- Soft delete: none.
- Retention: achievement history is retained indefinitely.
- Domain owner: gamification.

## referrals

- Purpose: record referral relationships and reward state.
- Key columns
  - `id`: PK
  - `referrer_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `referred_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `rewarded`
- Constraints
  - `UNIQUE (referred_id)` ensures each referred user is linked to exactly one referrer.
- Indexes
  - `idx_referrals_referrer_id`
- FK semantics: referral rows are removed if either user is deleted.
- Soft delete: none.
- Retention: referral history is retained indefinitely.
- Domain owner: growth / referral.

## referral_payouts

- Purpose: track referral bonus payouts for both the referrer and the referred user.
- Key columns
  - `id`: PK
  - `referral_id`: FK to `referrals(id)` with `ON DELETE CASCADE`
  - `challenge_id`: optional FK to `challenges(id)` for bonus attribution
  - `referrer_id`, `referred_id`
  - `referrer_amount_stroops`, `referred_amount_stroops`
  - `status`: `pending`, `sent`, or `failed`
- Constraints
  - `UNIQUE (referral_id)` ensures each referral earns at most one bonus payout row.
- Indexes
  - `idx_referral_payouts_referrer_id`
  - `idx_referral_payouts_referred_id`
  - `idx_referral_payouts_status`
- FK semantics: rows are removed if the underlying referral or users are deleted.
- Retention: referral bonus history is retained indefinitely.
- Domain owner: growth / referral.

## refunds

- Purpose: records one admin-triggered refund per challenge for audit and reconciliation.
- Key columns
  - `id`: PK
  - `challenge_id`: unique FK to `challenges(id)` with `ON DELETE CASCADE`
  - `admin_id`: admin user that initiated the refund
  - `reason`: operator-entered refund reason
  - `amount_stroops`: refunded USDC stroop amount
  - `destination`: Stellar account that received the refund
  - `tx_hash`: unique refund transaction hash
- Soft delete: not implemented.
- Retention: append-only for audit and reconciliation.

## audit_log

- Purpose: append-only audit trail of admin and system actions.
- Key columns
  - `id`: PK
  - `actor_id`: FK to `users(id)` with `ON DELETE SET NULL` (null for system actions)
  - `action`: action identifier
  - `entity`: entity type the action applies to
  - `entity_key`: optional identifier of the affected entity
  - `before` / `after`: JSONB snapshots of the row before and after the change
  - `created_at`: timestamp the action was recorded
- Indexes
  - `idx_audit_log_actor_id`
  - `idx_audit_log_entity`
  - `idx_audit_log_entity_key` (added in `apps/api/migrations/0015_idx_audit_log_entity_key.sql`)
  - `idx_audit_log_created_at`
- FK semantics: `actor_id` is set to `NULL` if the acting user is deleted.
- Soft delete: not implemented; rows are immutable.
- Retention: append-only; rows are never deleted.
- Domain owner: security / compliance.

## legal_documents

- Purpose: legal document metadata is not currently defined in the repository schema.
- Expected semantics: store legal version information, titles, and signed status requirements.
- Domain owner: compliance.
- Soft delete: not implemented.

## user_legal_acceptances

- Purpose: acceptance records for legal documents are not currently defined in the repository schema.
- Expected semantics: link users to accepted legal versions with timestamps.
- Domain owner: compliance.
- Soft delete: none; acceptance history should be retained.

## app_config

- Purpose: runtime-tunable key/value configuration (e.g. anti-cheat thresholds), added in `migrations/011_app_config.sql`.
- Key columns
  - `key`: PK, config key
  - `value`: JSONB config value
  - `updated_at`: maintained by the `app_config_updated_at` trigger
- Soft delete: none.
- Retention: rows are updated in place; no history is kept.
- Domain owner: platform configuration.

## gdpr_erasure_requests

- Purpose: tracks pending/executed/cancelled right-to-erasure requests, added in `migrations/023_gdpr_erasure.sql`.
- Key columns
  - `id`: PK
  - `user_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `requested_at`, `execute_at`: request time and the scheduled execution time (30-day grace period)
  - `cancelled_at`, `executed_at`: set when the request is cancelled or carried out
  - `admin_id`: FK to `users(id)` with `ON DELETE SET NULL`, the admin who actioned the request (if any)
- Indexes
  - `idx_gdpr_erasure_user_id`
- FK semantics: request rows are removed if the user is deleted; `admin_id` is cleared if the admin user is deleted.
- Soft delete: none.
- Retention: the actual anonymisation is performed by the `gdpr-erasure` BullMQ worker once `execute_at` elapses.
- Domain owner: compliance.

## notifications

- Purpose: per-user notification center records (payout receipts, badge awards, streak milestones, challenge reminders, and rank-overtaken alerts), added in `migrations/035_notifications.sql`.
- Key columns
  - `id`: PK
  - `user_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `type`: enum `notification_type` — `payout_received`, `badge_earned`, `streak_milestone`, plus `challenge_reminder` and `rank_overtaken` added in `migrations/043_challenge_reminders_and_api_keys.sql`
  - `payload`: JSONB notification payload
  - `read_at`: set when the user reads the notification
- Indexes
  - `idx_notifications_user_unread` (partial, on `user_id, created_at DESC` where `read_at IS NULL`)
- FK semantics: notifications are removed if the user is deleted.
- Soft delete: none.
- Retention: read notifications are retained; no automatic pruning.
- Domain owner: notifications.

## leagues

- Purpose: configurable per-brand league scoring weights, added in `migrations/041_experiments_moderation_and_league_weights.sql`.
- Key columns
  - `id`: PK
  - `brand_id`: FK to `brands(id)` with `ON DELETE CASCADE` (nullable for global leagues, e.g. seeded `bronze`/`silver`/`gold`)
  - `name`: league name
  - `scoring_weights`: JSONB `{speed, accuracy, streak}`, constrained by `leagues_scoring_weights_shape` to each be between 0 and 1 and sum to ~1
- FK semantics: leagues are removed if the owning brand is deleted.
- Soft delete: none.
- Retention: leagues are retained indefinitely.
- Domain owner: league scoring. `league_assignments.league_id`/`scoring_weights` reference this table.

## challenge_variants

- Purpose: A/B test variants of a challenge's question configuration, added in `migrations/041_experiments_moderation_and_league_weights.sql`.
- Key columns
  - `id`: PK
  - `challenge_id`: FK to `challenges(id)` with `ON DELETE CASCADE`
  - `name`: variant name, unique per challenge (`challenge_variants_challenge_name_idx`)
  - `question_config`: JSONB variant-specific question configuration
  - `status`: `active`, `ended`, or `promoted`
- FK semantics: variants are removed if the parent challenge is deleted.
- Soft delete: none; lifecycle tracked via `status`.
- Retention: retained indefinitely for experiment history.
- Domain owner: challenge experimentation. `game_sessions.variant_id` references this table.

## challenge_tiers

- Purpose: entry-fee/prize-pool tiers for a challenge, added in `migrations/041_experiments_moderation_and_league_weights.sql`.
- Key columns
  - `id`: PK
  - `challenge_id`: FK to `challenges(id)` with `ON DELETE CASCADE`
  - `name`: tier name, unique per challenge (`challenge_tiers_challenge_name_idx`)
  - `entry_fee_stroops`: entry fee, must be `>= 0`
  - `prize_pool_stroops`: prize pool, must be `> 0`
- FK semantics: tiers are removed if the parent challenge is deleted.
- Soft delete: none.
- Retention: retained indefinitely.
- Domain owner: challenge monetization. `game_sessions.tier_id` references this table.

## user_blocks

- Purpose: records a user blocking another user, added in `migrations/041_experiments_moderation_and_league_weights.sql`.
- Key columns
  - `blocker_id`, `blocked_id`: composite PK, both FK to `users(id)` with `ON DELETE CASCADE`
  - `created_at`: when the block was created
- Constraints
  - `user_blocks_no_self` prevents a user from blocking themselves.
- FK semantics: block rows are removed if either user is deleted.
- Soft delete: none; a block is removed by deleting the row.
- Retention: retained until unblocked.
- Domain owner: trust & safety.

## user_reports

- Purpose: user-submitted reports against other users, added in `migrations/041_experiments_moderation_and_league_weights.sql`.
- Key columns
  - `id`: PK
  - `reporter_id`, `reported_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `reason`, `details`: report reason and free-text details
  - `status`: `open`, `resolved`, or `dismissed`
  - `resolved_by`: FK to `users(id)` with `ON DELETE SET NULL`
  - `resolved_at`: when the report was resolved
- Constraints
  - `user_reports_no_self` prevents a user from reporting themselves.
- Indexes
  - `user_reports_status_created_idx` (`status`, `created_at DESC`)
- FK semantics: reports are removed if either the reporter or reported user is deleted; `resolved_by` is cleared if the resolving admin is deleted.
- Soft delete: none; lifecycle tracked via `status`.
- Retention: retained indefinitely.
- Domain owner: trust & safety.

## challenge_licenses

- Purpose: opt-in brand-to-brand licensing of a challenge format, added in `migrations/040_challenge_licenses.sql`.
- Key columns
  - `id`: PK
  - `source_challenge_id`: FK to `challenges(id)` with `ON DELETE RESTRICT`
  - `licensor_brand_id`, `licensee_brand_id`: FK to `brands(id)` with `ON DELETE RESTRICT`
  - `fee_bps`: license fee in basis points (0–5000)
- Constraints
  - `challenge_licenses_distinct_brands` prevents a brand from licensing to itself.
  - `challenge_licenses_unique_acquisition`: `UNIQUE (source_challenge_id, licensee_brand_id)`.
- Indexes
  - `idx_challenge_licenses_licensor`, `idx_challenge_licenses_licensee`
- FK semantics: deleting a referenced challenge or brand is restricted while licenses exist.
- Soft delete: none.
- Retention: retained indefinitely.
- Domain owner: challenge licensing. `challenges.challenge_license_id` references this table for licensed copies.

## challenge_reminders

- Purpose: scheduled reminder emails for an upcoming challenge, added in `migrations/043_challenge_reminders_and_api_keys.sql`.
- Key columns
  - `id`: PK
  - `challenge_id`: FK to `challenges(id)` with `ON DELETE CASCADE`
  - `user_id`: FK to `users(id)` with `ON DELETE CASCADE` (nullable, for non-account reminders)
  - `email`: recipient email
  - `lead_time_minutes`: minutes before challenge start to send the reminder
  - `scheduled_for`: computed send time
  - `sent_at`: set once sent
- Constraints
  - `unq_challenge_email_reminder`: `UNIQUE (challenge_id, email)`
- Indexes
  - `idx_challenge_reminders_dispatch` (`challenge_id`, `sent_at`)
- FK semantics: reminders are removed if the challenge or user is deleted.
- Soft delete: none.
- Retention: retained after sending for dispatch-history purposes.
- Domain owner: notifications.

## api_keys

- Purpose: personal, read-only programmatic API keys, added in `migrations/043_challenge_reminders_and_api_keys.sql`.
- Key columns
  - `id`: PK
  - `user_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `name`: user-facing label for the key
  - `key_prefix`: non-secret prefix shown to the user
  - `key_hash`: unique hash of the full key
  - `scopes`: text array of granted scopes, defaults to `{read:stats}`
  - `last_used_at`, `revoked_at`: usage and revocation timestamps
- Indexes
  - `idx_api_keys_user_id`
  - `idx_api_keys_hash` (partial, where `revoked_at IS NULL`)
- FK semantics: keys are removed if the owning user is deleted.
- Soft delete: revocation is tracked via `revoked_at` rather than row deletion.
- Retention: revoked keys are retained for audit purposes.
- Domain owner: API access control.

## push_subscriptions

- Purpose: one row per browser/device Web Push subscription, so notifications can be delivered when the user has no tab open, added in `migrations/044_web_push_subscriptions.sql`.
- Key columns
  - `id`: PK
  - `user_id`: FK to `users(id)` with `ON DELETE CASCADE`
  - `endpoint`: push service endpoint URL (max 2048 chars)
  - `p256dh`, `auth`: push subscription keys
  - `user_agent`: originating browser/device
  - `failure_count`: incremented on delivery failure
  - `last_used_at`: last successful delivery
- Constraints
  - `unq_push_subscriptions_user_endpoint`: `UNIQUE (user_id, endpoint)`
- Indexes
  - `idx_push_subscriptions_user_id`
  - `idx_push_subscriptions_failures` (partial, where `failure_count > 0`) to support pruning repeatedly-failing subscriptions
- FK semantics: subscriptions are removed if the owning user is deleted.
- Soft delete: none; failing subscriptions are pruned based on `failure_count`.
- Retention: pruned periodically based on failure count; otherwise retained.
- Domain owner: notifications. Delivery is gated by `users.push_notifications_enabled` (added in the same migration).

## archive tables

- Tables: `challenges_archive` and `game_sessions_archive`, created in `apps/api/migrations/0007-archive-tables.sql`.
- Purpose: preserve historical rows moved out of the primary transactional tables after live purge.
- Schema: each is created with `CREATE TABLE ... (LIKE <live_table> INCLUDING ALL)`, so columns, defaults, constraints, and indexes mirror `challenges` and `game_sessions`.
- Population: the monthly `archive` BullMQ job (`apps/api/src/queues/archive.queue.ts`) moves settled challenges ended more than 90 days ago, and their game sessions, into these tables and deletes the live rows in a single transaction.
- Soft delete / retention: archive tables have no soft-delete marker; archived rows are retained indefinitely for historical reads.
- Domain owner: challenge lifecycle / gameplay state.

---

## Regenerating the ER diagram

Run from the repository root:

```bash
pnpm docs:db
```

If `DATABASE_URL` is unset, the script defaults to the local development DB at:

```bash
postgresql://brandblitz:brandblitz_dev@127.0.0.1:5432/brandblitz?sslmode=disable
```

CI asserts that the generated diagram matches `docs/db/er.svg`.
The tbls generator is pinned to `v1.94.5` in both `package.json` and
`.github/workflows/db-dual-path.yml`; intentionally bump both pins together
when changing the renderer, then verify the generated SVG diff.
