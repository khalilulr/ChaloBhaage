import { RiskConfig, SignalCode } from '../../common/config/risk-config.types';

export type ActivityType = 'run' | 'walk' | 'treadmill';
export type OwnerType = 'guest' | 'user';
export type RiskLevel = 'low' | 'medium' | 'high';
export type Verdict = 'verified' | 'flagged';

export interface TrackPoint {
  lat: number;
  lng: number;
  t: number;
  acc?: number;
  alt?: number;
}

export interface ActivitySplit {
  km: number;
  seconds: number;
}

export interface ActivityDeviceInfo {
  model?: string | null;
  app_version?: string | null;
  mock_location?: boolean | null;
}

export interface ActivitySummaryInput {
  activity_id: string;
  owner_id: string;
  owner_type: OwnerType;
  activity_type: ActivityType;
  started_at: string; // ISO UTC
  ended_at: string; // ISO UTC
  duration_s: number;
  distance_m: number; // computed (or treadmill distance)
  reported_distance_m?: number | null;
  steps?: number | null;
  mock_location?: boolean | null;
  source?: string | null;
  room_id?: string | null;
  device?: ActivityDeviceInfo | null;
  track_available: boolean;
  avg_pace_s_per_km?: number | null;
  splits?: ActivitySplit[];
  point_count?: number;
  dropped_points?: number;
}

export interface UserBaselineInput {
  runs_count: number;
  avg_pace_s_per_km: number | null;
  best_5k_s: number | null;
  weekly_km: number | null;
}

export interface RecentAssessmentSummary {
  id: string;
  activity_id: string;
  owner_id: string;
  activity_type: ActivityType;
  started_at: string;
  ended_at: string;
  distance_m: number;
  duration_s: number;
  avg_pace_s_per_km: number | null;
  track_fingerprint: string | null;
  final_outcome: 'cleared' | 'confirmed_suspicious' | null;
  verdict: Verdict;
}

export interface FingerprintMatch {
  activity_id: string;
  owner_id: string;
}

export interface TrackAnalysisMetrics {
  point_count: number;
  kept_point_count: number;
  dropped_points: number;
  filtered_distance_m: number;
  avg_speed_ms: number | null;
  avg_pace_s_per_km: number | null;
  max_smoothed_speed_ms: number;
  max_smoothed_speed_duration_s: number;
  max_speed_jump_ms: number;
  max_teleport_speed_ms: number;
  max_gap_displacement_m: number;
  has_large_gap_displacement: boolean;
  vehicle_window_avg_ms: number | null;
  vehicle_window_min_ms: number | null;
  vehicle_window_speed_cv: number | null;
  vehicle_window_count: number;
  lateral_noise_median_m: number | null;
  straightness_ratio: number | null;
  repeat_fraction: number | null;
}

export interface DetectorContext {
  activity: ActivitySummaryInput;
  track: TrackPoint[] | null;
  trackFetchFailed: boolean;
  baseline: UserBaselineInput | null;
  recentAssessments: RecentAssessmentSummary[];
  /** Matching track fingerprints across all owners (excluding this activity_id). */
  matchingTrackFingerprints: FingerprintMatch[];
  /** Total prior activities for the owner (across types). Defaults to recentAssessments length. */
  totalUserActivities: number;
  /** Trailing 4-week average weekly km for the owner (for WEEKLY_JUMP). */
  fourWeekAvgWeeklyKm: number | null;
  /** Distance in km accumulated this week before the current activity. */
  currentWeekPriorKm: number;
  /** Treadmill distance in metres on the same UTC date for the owner before this activity. */
  sameDayTreadmillDistanceM: number;
  analysis: TrackAnalysisMetrics;
  trackFingerprint: string | null;
}

export interface RiskSignal {
  code: SignalCode;
  weight: number;
  detail: Record<string, unknown>;
}

export interface Detector {
  readonly code: SignalCode;
  readonly category: 'human_possibility' | 'personal_history';
  evaluate(context: DetectorContext, config: RiskConfig): RiskSignal[];
}

export interface RiskEvaluationInput {
  activity: ActivitySummaryInput;
  track: TrackPoint[] | null;
  trackFetchFailed?: boolean;
  mock_location?: boolean | null;
  steps?: number | null;
  baseline?: UserBaselineInput | null;
  recentAssessments?: RecentAssessmentSummary[];
  matchingTrackFingerprints?: FingerprintMatch[];
  totalUserActivities?: number;
  fourWeekAvgWeeklyKm?: number | null;
  currentWeekPriorKm?: number;
  sameDayTreadmillDistanceM?: number;
}

export interface RiskAssessmentResult {
  risk_score: number;
  risk_level: RiskLevel;
  verdict: Verdict;
  signals: RiskSignal[];
  analysis: TrackAnalysisMetrics;
  track_fingerprint: string | null;
  config_version: number;
  model_version: string;
}
