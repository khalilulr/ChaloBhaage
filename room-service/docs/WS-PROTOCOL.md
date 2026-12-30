# ChaloBhaage Room Service — Realtime WebSocket Protocol

## Endpoint & Authentication

- **Gateway URL**: `ws://<host>:3000/rooms/{room_id}?token=<jwt>` (and `ws://<host>:3000/rooms/{room_id}/paths?token=<jwt>`)
- **Upstream**: `room-service` port `3006`, proxied by `api-gateway` (`auth: 'token'`, `room-ws` user rate limit 60 req/min).
- **Auth rules**:
  - Valid RS256 JWT (user or guest) required in `?token=` query string (or `Authorization: Bearer <jwt>` on direct connections).
  - Caller must be an active (non-removed) member of `{room_id}`; removed/non-members are closed with `4403` (`{ type: 'error', code: 'FORBIDDEN' }`).
  - `/rooms/{room_id}/paths` is restricted to `premium` signed-in users when the room has `live_positions_mode: "live"`. Guests, non-premium users, or `results_only` rooms receive `4403`.
- **Limits & Heartbeat**:
  - Max incoming frame size: `1024` bytes (close `1009` `PAYLOAD_TOO_LARGE`).
  - Max incoming rate: `10` messages/sec per socket (close `1008` `RATE_LIMITED`).
  - Clients may send `{ "type": "heartbeat" }` or `{ "type": "ping" }`; server responds `{ "type": "pong", "server_time": "...", "server_now_ms": ... }`.
  - Send `{ "type": "subscribe" }` to re-request the current full personalized snapshot (`lobby`, `countdown`, `standings`, or `progress_ack`).
  - **Presence timeout (`presence_timeout_s`, config default `30` s)**: disconnecting in `lobby` immediately updates `connected: false`; staying disconnected past `presence_timeout_s` removes the runner (`runner_left`), transfers host if needed (`host_changed`), or closes an empty lobby (`room.closed`).

## Server Events & Ordering (`version`)

All lobby/lifecycle events include a monotonically increasing per-room integer `version` (`rooms.event_version`), persisted in `room_events`. Clients should ignore any event with `version < lastSeenVersion` (except idempotent `lobby` snapshots at equal `version` after reconnect).

1. **Full Lobby Snapshot (`lobby`)** — sent automatically on subscribe/reconnect and after lobby state changes:
   Includes Section 4 fields (`room_id`, `code`, `title`, `race_type`, `target`, `unit`, `slots`, `joined`, `status`, `live_positions_mode`, `mode_notice`, `host_runner_id`, `me`, `runners[]`, `server_now_ms`, `version`) alongside compatibility fields (`members`, `waiting_slots`, `can_start`, `live_mode_if_started_now`, `guest_count`).
2. **`runner_joined`**: `{ type: "runner_joined", room_id, version, server_now_ms, runner }`
3. **`runner_left`**: `{ type: "runner_left", room_id, version, runner_id, server_now_ms, reason? }`
4. **`runner_removed`**: `{ type: "runner_removed", room_id, version, runner_id, display_name, reason, server_now_ms }` (target runner's socket is then closed with `4403`).
5. **`host_changed`**: `{ type: "host_changed", room_id, version, new_host_runner_id, new_host_name, server_now_ms }`
6. **`slots_changed`**: `{ type: "slots_changed", room_id, version, slots, joined, can_start, server_now_ms }`
7. **`room.countdown` (and `countdown`)**: `{ type: "room.countdown", room_id, version, start_at_ms, server_now_ms, seconds, go_at, live_positions_mode }`
8. **`room.started`**: `{ type: "room.started", room_id, version, status: "live", live_positions_mode, start_at_ms, server_now_ms }`
9. **`room.closed`**: `{ type: "room.closed", room_id, version, reason, server_now_ms }` (`reason`: `"empty"` | `"idle_timeout"`).
10. **Live Race Frames & REST Paths**:
    - Client sends `{ "type": "progress", "distance_m": 1200, "t": 1735..., "lat"?: ..., "lng"?: ..., "points"?: [...] }`.
    - Server replies with `progress_ack` (`{ type: "progress_ack", room_id, member_id, distance_m, accepted, server_time, version, server_now_ms }`) or `progress_rejected` (`SPEED_JUMP`).
    - **`standings` (`live_mode = "live"` only)**: personalized per connected runner on fanout and subscribe:
      ```json
      {
        "type": "standings",
        "room_id": "rm_01J...",
        "version": 12,
        "server_time": "2026-12-10T10:05:00.000Z",
        "server_now_ms": 1765361100000,
        "race": { "type": "distance", "target": 5, "unit": "km", "status": "live" },
        "me_runner_id": "mb_01",
        "runners": [
          {
            "runner_id": "mb_02",
            "display_name": "Meera",
            "initial": "M",
            "color_key": "teal",
            "rank": 1,
            "progress_pct": 64.2,
            "distance_m": 3210,
            "gap_to_me_m": 210,
            "status": "active",
            "finished_at_ms": null
          },
          {
            "runner_id": "mb_01",
            "display_name": "Aarav",
            "initial": "A",
            "color_key": "crimson",
            "rank": 2,
            "progress_pct": 60,
            "distance_m": 3000,
            "gap_to_me_m": 0,
            "status": "active",
            "finished_at_ms": null
          }
        ],
        "standings": [{ "member_id": "mb_02", "name": "Meera", "color": "#2A9D8F", "distance_m": 3210, "fraction": 0.642, "finish_s": null, "left_early": false }]
      }
      ```
      - `gap_to_me_m` is signed (`runner.distance_m - me.distance_m`): positive means ahead of `me`, negative means behind `me`, `0` for `me`.
      - For `timed` races, `progress_pct` is elapsed-time based (`0..100`) and `rank` is ordered by `distance_m` DESC.
      - Runner `status`: `"active" | "disconnected" | "left" | "finished"`.
    - **`results_only` mode**: other runners' positions are never broadcast (`standings` is omitted). The server sends an enriched `progress_ack` containing only the caller's own `progress_pct`, `distance_m`, `me_runner_id`, `runners: []`, `live_positions_mode: "results_only"`, and `mode_notice`.
    - **`member_state`**: `{ type: "member_state", room_id, member_id, state: "active" | "left", distance_m, server_time }`
    - **`race.ended`**: `{ type: "race.ended", room_id, version, reason: "all_finished" | "all_left" | "timeout", finished_at, server_now_ms }` emitted before `finished` when the race closes.
    - **`room.results_updated`**: `{ type: "room.results_updated", room_id, version, results_version, reason: "runner_disqualified" | "runner_restored" | "ranks_adjusted", podium_ids, pending_verification_count, runners, server_now_ms }` emitted when post-finish verification disqualifies/restores a runner or shifts adjusted ranks.
    - **Pro Live Map REST & WS**: `GET /v1/rooms/{id}/paths` (proxied through `api-gateway`, rate-limited, downsampled per runner to `paths_max_points` and gated by `403 PRO_REQUIRED` / `403 NOT_AVAILABLE`) complements `ws://<host>:3000/rooms/{id}/paths?token=<jwt>`.
