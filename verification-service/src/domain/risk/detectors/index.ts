import { Detector } from '../types';
import {
  DistanceMismatchDetector,
  DuplicateActivityDetector,
  DuplicateTrackDetector,
  ElitePaceDetector,
  ImpossibleDurationDetector,
  ImpossiblePaceDetector,
  ImpossibleSpeedDetector,
  MockLocationDetector,
  OverlappingActivitiesDetector,
  RepeatedPointsDetector,
  SmoothTrackDetector,
  SpeedJumpDetector,
  StepsPaceMismatchDetector,
  StraightLineDetector,
  StrideImplausibleDetector,
  TeleportDetector,
  TreadmillDailyCapDetector,
  TreadmillManualDetector,
  VehiclePatternDetector,
  WalkTooFastDetector,
} from './human-possibility.detectors';
import {
  BaselineDeviationDetector,
  NewAccountEliteDetector,
  WeeklyJumpDetector,
} from './personal-history.detectors';

export * from './human-possibility.detectors';
export * from './personal-history.detectors';

export function createDefaultDetectors(): Detector[] {
  return [
    new ImpossiblePaceDetector(),
    new ElitePaceDetector(),
    new WalkTooFastDetector(),
    new ImpossibleSpeedDetector(),
    new SpeedJumpDetector(),
    new TeleportDetector(),
    new StepsPaceMismatchDetector(),
    new StrideImplausibleDetector(),
    new VehiclePatternDetector(),
    new MockLocationDetector(),
    new SmoothTrackDetector(),
    new StraightLineDetector(),
    new RepeatedPointsDetector(),
    new DistanceMismatchDetector(),
    new OverlappingActivitiesDetector(),
    new DuplicateActivityDetector(),
    new DuplicateTrackDetector(),
    new TreadmillManualDetector(),
    new TreadmillDailyCapDetector(),
    new ImpossibleDurationDetector(),
    new BaselineDeviationDetector(),
    new WeeklyJumpDetector(),
    new NewAccountEliteDetector(),
  ];
}
