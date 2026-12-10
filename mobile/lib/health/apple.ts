/**
 * Apple HealthKit wrapper. iOS-only; on Android every call is a safe
 * no-op so the screen that renders it can stay cross-platform.
 *
 * HealthKit is a native bridge and will NOT work inside Expo Go — it
 * requires a dev-client or production build. Callers should guard UI
 * accordingly (useIsSupported).
 */
import { Platform } from 'react-native';
import type { HealthKitPermissions } from 'react-native-health';

// Lazy-load the native module: on Android the require would still work
// (it's just TS), but we never want to touch it. Guard everything.
let AppleHealthKit: typeof import('react-native-health').default | null = null;
if (Platform.OS === 'ios') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    AppleHealthKit = require('react-native-health').default;
  } catch {
    // The library isn't linked yet (Expo Go). Leave null; isSupported() returns false.
    AppleHealthKit = null;
  }
}

export interface AppleWorkout {
  id: string;
  activityName: string;      // 'Running', 'HighIntensityIntervalTraining', etc.
  activityId: number;
  start: string;             // ISO
  end: string;               // ISO
  duration: number;          // minutes (per react-native-health convention)
  distance: number;          // meters (0 for strength-only)
  calories: number;
  sourceName: string;        // 'Apple Watch', 'Strava', etc.
  tracked: boolean;
}

export function isSupported(): boolean {
  return Platform.OS === 'ios' && !!AppleHealthKit;
}

function permissions(): HealthKitPermissions {
  // react-native-health keys. We read workouts, HR, distance, steps and
  // energy burned so we can derive PRs + populate weekly stats.
  if (!AppleHealthKit) {
    return { permissions: { read: [], write: [] } };
  }
  const P = AppleHealthKit.Constants.Permissions;
  return {
    permissions: {
      read: [
        P.Workout,
        P.HeartRate,
        P.DistanceWalkingRunning,
        P.DistanceCycling,
        P.StepCount,
        P.ActiveEnergyBurned,
      ],
      write: [P.Workout],
    },
  };
}

/** Prompts the Health permission sheet. Resolves true on success. */
export function requestAuthorization(): Promise<boolean> {
  if (!isSupported() || !AppleHealthKit) return Promise.resolve(false);
  return new Promise((resolve) => {
    AppleHealthKit!.initHealthKit(permissions(), (err) => {
      resolve(!err);
    });
  });
}

/**
 * Fetch workouts since `sinceISO`. Returns an empty array if permissions
 * are denied or HealthKit is unavailable.
 */
export function getWorkoutsSince(sinceISO: string): Promise<AppleWorkout[]> {
  if (!isSupported() || !AppleHealthKit) return Promise.resolve([]);
  return new Promise((resolve) => {
    AppleHealthKit!.getAnchoredWorkouts(
      { startDate: sinceISO } as any,
      (err, res) => {
        if (err || !res?.data) return resolve([]);
        resolve(
          res.data.map((w) => ({
            id: w.id,
            activityName: w.activityName,
            activityId: w.activityId,
            start: w.start,
            end: w.end,
            duration: w.duration,
            distance: w.distance,
            calories: w.calories,
            sourceName: w.sourceName,
            tracked: w.tracked,
          }))
        );
      }
    );
  });
}

/**
 * Normalises an Apple activity name into one of our PR slugs when the
 * workout's distance + duration qualify. Returns null when the workout
 * isn't a candidate for auto-PR logging.
 */
export function matchPrSlug(w: AppleWorkout): string | null {
  const name = (w.activityName || '').toLowerCase();
  const distKm = (w.distance || 0) / 1000;

  if (name.includes('running')) {
    // Round to one decimal to allow for Garmin / phone drift.
    if (distKm >= 4.8 && distKm <= 5.3) return '5k-run-time';
    if (distKm >= 20.6 && distKm <= 21.5) return 'half-marathon-time';
    if (distKm >= 41.5 && distKm <= 42.6) return 'marathon-time';
  }
  // Hyrox, triathlons and burpees don't have a reliable HealthKit code,
  // so those stay manual-entry for now.
  return null;
}
