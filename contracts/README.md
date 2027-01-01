# ChaloBhaage Event Contracts (v1)

Canonical JSON Schema (draft-07) definitions for all domain events published across ChaloBhaage microservices.
Each service copies the schemas it produces or consumes into `<service>/contracts/` unchanged.
Run `scripts/check-contracts.ts` to verify byte-for-byte identity against this directory.

## Event Envelope

Every event shares the same top-level envelope (`additionalProperties: true`, all 7 fields required):

```json
{
  "event_id": "string",
  "type": "<event.type>",
  "version": 1,
  "occurred_at": "date-time (RFC 3339)",
  "producer": "string",
  "trace_id": "string",
  "payload": {}
}
```

## Events

| Event | Producer | Required Payload Fields | Schema |
| --- | --- | --- | --- |
| `activity.submitted` | `activity-service` | `activity_id`, `owner_id`, `owner_type` (`guest\|user`), `type` (`run\|walk\|treadmill`), `source`, `started_at`, `ended_at`, `distance_m`, `reported_distance_m`, `computed_distance_m`, `duration_s`, `steps\|null`, `avg_pace_s_per_km\|null`, `splits` (`int[]`), `point_count`, `dropped_points`, `device` (`object`), `room_id\|null`, `track_available` (`bool`) | [`activity.submitted.v1.json`](./activity.submitted.v1.json) |
| `activity.verified` | `verification-service` | `activity_id`, `owner_id`, `owner_type`, `type`, `started_at`, `distance_m`, `duration_s`, `avg_pace_s_per_km`, `best_km_s\|null`, `splits`, `room_id\|null`, `risk_level`, `config_version`, `source` (`auto\|review`) | [`activity.verified.v1.json`](./activity.verified.v1.json) |
| `activity.flagged` | `verification-service` | `activity_id`, `owner_id`, `owner_type`, `type`, `started_at`, `distance_m`, `duration_s`, `avg_pace_s_per_km`, `risk_level` (`medium\|high`), `config_version` | [`activity.flagged.v1.json`](./activity.flagged.v1.json) |
| `activity.rejected` | `verification-service` | `activity_id`, `owner_id`, `owner_type`, `type`, `started_at`, `distance_m`, `duration_s`, `avg_pace_s_per_km`, `room_id\|null`, `risk_level`, `config_version`, `review_id`, `source` (`review`) | [`activity.rejected.v1.json`](./activity.rejected.v1.json) |
| `appeal.resolved` | `verification-service` | `appeal_id`, `activity_id`, `user_id`, `outcome` (`overturned\|upheld`) | [`appeal.resolved.v1.json`](./appeal.resolved.v1.json) |
| `user.levels_blocked.changed` | `verification-service` | `user_id`, `blocked`, `blocked_until\|null` | [`user.levels_blocked.changed.v1.json`](./user.levels_blocked.changed.v1.json) |
| `coins.credited` | `wallet-service` | `user_id`, `owner_type`, `amount` (`>0`), `reason`, `ref_id`, `ledger_id`, `balance` | [`coins.credited.v1.json`](./coins.credited.v1.json) |
| `coins.debited` | `wallet-service` | `user_id`, `owner_type`, `amount` (`>0`), `reason`, `ref_id`, `ledger_id`, `balance` | [`coins.debited.v1.json`](./coins.debited.v1.json) |
| `shop.purchased` | `wallet-service` | `user_id`, `purchase_id`, `item_id`, `item_type` | [`shop.purchased.v1.json`](./shop.purchased.v1.json) |
| `level.cleared` | `progression-service` | `user_id`, `level`, `activity_id`, `coin_reward` | [`level.cleared.v1.json`](./level.cleared.v1.json) |
| `level.skipped` | `progression-service` | `user_id`, `skip_id`, `from_level`, `to_level`, `levels` (`int[]`) | [`level.skipped.v1.json`](./level.skipped.v1.json) |
| `rank.changed` | `progression-service` | `user_id`, `type` (`run\|walk`), `tier` | [`rank.changed.v1.json`](./rank.changed.v1.json) |
| `badge.awarded` | `progression-service` | `user_id`, `badge_id` | [`badge.awarded.v1.json`](./badge.awarded.v1.json) |
| `race.finished` | `room-service` | `room_id`, `mode` (`timed\|distance`), `results` (`[{member_id, subject_id, subject_type, rank, distance_m, finish_s\|null, tied}]`) | [`race.finished.v1.json`](./race.finished.v1.json) |
| `room.results_updated` | `room-service` | `room_id`, `results_version`, `reason` (`runner_disqualified\|runner_restored\|ranks_adjusted`), `podium_ids`, `affected_members` | [`room.results_updated.v1.json`](./room.results_updated.v1.json) |
| `premium.changed` | `subscription-service` | `user_id`, `premium`, `premium_until\|null` | [`premium.changed.v1.json`](./premium.changed.v1.json) |
| `config.published` | `config-service` | `version`, `effective_at` | [`config.published.v1.json`](./config.published.v1.json) |
| `account.created` | `identity-service` | `user_id`, `provider` | [`account.created.v1.json`](./account.created.v1.json) |
| `account.merged` | `identity-service` | `merge_id`, `guest_id`, `user_id` | [`account.merged.v1.json`](./account.merged.v1.json) |
| `account.merge.acked` | any service | `merge_id`, `service` | [`account.merge.acked.v1.json`](./account.merge.acked.v1.json) |
| `subject.deleted` | `identity-service` / expiry jobs | `subject_id`, `subject_type` | [`subject.deleted.v1.json`](./subject.deleted.v1.json) |
| `subject.export.requested` | `identity-service` | `user_id`, `export_id` | [`subject.export.requested.v1.json`](./subject.export.requested.v1.json) |

## Assumptions

- Single-service `producer` names follow the repository `<name>-service` convention (`activity-service`, `verification-service`, `wallet-service`, `progression-service`, `room-service`, `subscription-service`, `config-service`, `identity-service`); multi-producer events (`account.merge.acked`, `subject.deleted`) allow any non-empty string.
- `ref_id` in `coins.credited` and `coins.debited` allows `["string", "null"]` (matching `wallet-service`), and coin `amount`/`balance`/`coin_reward` are integers (`>= 1` for `amount`, `>= 0` for `balance` and `coin_reward`).
- `avg_pace_s_per_km` is `number` in `activity.verified` and `activity.flagged` (only fields explicitly marked `|null` in the spec accept `null`).
- `tier` in `rank.changed` and `provider` in `account.created` allow any non-empty string so config-driven rank tiers and new auth providers do not break schema validation.
- ID fields enforce `minLength: 1` rather than producer-specific prefixes so all services validate uniformly.
