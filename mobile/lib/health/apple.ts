/**
 * Apple HealthKit wrapper (via @kingstinct/react-native-healthkit).
 * iOS-only; on Android every call is a safe no-op so the screen can
 * stay cross-platform.
 *
 * HealthKit is a native bridge — will NOT work inside Expo Go, needs
 * a dev client or production build. Callers should guard UI with
 * isSupported().
 */
import { Platform } from 'react-native';

// Lazy-load — Android can't require the module (native only).
type Hk = typeof import('@kingstinct/react-native-healthkit');
let HK: Hk | null = null;
if (Platform.OS === 'ios') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    HK = require('@kingstinct/react-native-healthkit');
  } catch {
    HK = null;
  }
}

export interface AppleWorkout {
  id: string;
  activityType: number;        // HKWorkoutActivityType enum (37 = running)
  startISO: string;
  endISO: string;
  duration_s: number;
  distance_m: number;          // 0 when not reported
  calories: number;            // 0 when not reported
  sourceName: string;          // 'Apple Watch', 'Strava', etc.
}

export function isSupported(): boolean {
  if (Platform.OS !== 'ios' || !HK) return false;
  try {
    return HK.isHealthDataAvailable();
  } catch {
    return false;
  }
}

/** Prompts the Health permission sheet. Resolves true on success. */
export async function requestAuthorization(): Promise<boolean> {
  if (!isSupported() || !HK) return false;
  try {
    return await HK.requestAuthorization({
      toRead: [
        'HKWorkoutTypeIdentifier',
        'HKQuantityTypeIdentifierHeartRate',
        'HKQuantityTypeIdentifierDistanceWalkingRunning',
        'HKQuantityTypeIdentifierDistanceCycling',
        'HKQuantityTypeIdentifierStepCount',
        'HKQuantityTypeIdentifierActiveEnergyBurned',
      ],
      toShare: ['HKWorkoutTypeIdentifier'],
    });
  } catch {
    return false;
  }
}

/**
 * Fetch workouts since `sinceISO`. Returns [] if denied or unavailable.
 * Converts kingstinct's Quantity (meters, seconds, kcal) into flat
 * numbers so callers don't juggle units.
 */
export async function getWorkoutsSince(sinceISO: string): Promise<AppleWorkout[]> {
  if (!isSupported() || !HK) return [];
  try {
    const samples = await HK.queryWorkoutSamples({
      limit: -1,
      ascending: false,
      filter: { startDate: new Date(sinceISO) } as any,
    });
    return samples.map((w: any) => ({
      id: String(w.uuid),
      activityType: Number(w.workoutActivityType),
      startISO: new Date(w.startDate).toISOString(),
      endISO: new Date(w.endDate).toISOString(),
      duration_s: Math.round(Number(w.duration?.quantity) || 0),
      distance_m: Math.round(Number(w.totalDistance?.quantity) || 0),
      calories: Math.round(Number(w.totalEnergyBurned?.quantity) || 0),
      sourceName: String(w.sourceRevision?.source?.name || 'Apple Health'),
    }));
  } catch {
    return [];
  }
}

/**
 * Normalise an Apple workout into one of our PR slugs when distance
 * qualifies. HKWorkoutActivityType.running === 37.
 */
export function matchPrSlug(w: AppleWorkout): string | null {
  if (w.activityType !== 37) return null;
  const distKm = (w.distance_m || 0) / 1000;
  if (distKm >= 4.8 && distKm <= 5.3) return '5k-run-time';
  if (distKm >= 20.6 && distKm <= 21.5) return 'half-marathon-time';
  if (distKm >= 41.5 && distKm <= 42.6) return 'marathon-time';
  return null;
}

/** Human-readable label for the activity, for display + wearable_workouts.workout_type. */
export function workoutTypeLabel(activityType: number): string {
  switch (activityType) {
    case 37: return 'Running';
    case 13: return 'Cycling';
    case 24: return 'Hiking';
    case 52: return 'Walking';
    case 46: return 'Swimming';
    case 35: return 'Rowing';
    case 20: return 'Functional Strength';
    case 50: return 'Traditional Strength';
    case 25: return 'HIIT';
    case 63: return 'Yoga';
    default: return 'Workout';
  }
}
