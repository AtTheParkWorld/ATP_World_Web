/**
 * Apple Health connection screen.
 *
 * Flow:
 *   1. First visit — "Connect Apple Health" button triggers the native
 *      permission sheet (via lib/health/apple.ts).
 *   2. On grant, we remember the opt-in in MMKV so we don't re-prompt,
 *      and we immediately pull the last 30 days of workouts and mirror
 *      them to the backend as 'phone' provider wearable workouts.
 *   3. "Sync now" repeats the fetch; the backend dedups on client_id.
 *   4. Running workouts at 5K/21.1K/42.2K distance auto-create PR
 *      entries with source='wearable'.
 *
 * Android gets a friendly "iOS only — Google Health coming soon" card.
 */
import { useEffect, useState } from 'react';
import { Alert, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { MMKV } from 'react-native-mmkv';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { colors, fontFamily } from '@/lib/theme/tokens';
import {
  getWorkoutsSince,
  isSupported,
  matchPrSlug,
  requestAuthorization,
  type AppleWorkout,
} from '@/lib/health/apple';
import { postManualWorkout } from '@/lib/api/wearables';
import { addPr } from '@/lib/api/prs';

const prefs = new MMKV({ id: 'atp-apple-health' });
const K_CONNECTED = 'connected';
const K_LAST_SYNC = 'last_sync';

export default function Health() {
  const qc = useQueryClient();
  const supported = isSupported();
  const [connected, setConnected] = useState(() => prefs.getBoolean(K_CONNECTED) ?? false);
  const [lastSync, setLastSync] = useState<string | null>(() => prefs.getString(K_LAST_SYNC) ?? null);
  const [status, setStatus] = useState<string>('');

  useEffect(() => {
    if (connected) {
      // Silently top-up on open so the "Last sync" time stays fresh.
      void runSync(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function connect() {
    if (!supported) return;
    setStatus('Requesting Apple Health permission…');
    const ok = await requestAuthorization();
    if (!ok) {
      Alert.alert(
        'Permission denied',
        'ATP needs Apple Health permission to log your workouts and PRs. You can enable it in Settings → Privacy → Health → ATP.'
      );
      setStatus('');
      return;
    }
    prefs.set(K_CONNECTED, true);
    setConnected(true);
    setStatus('Connected. Pulling your workouts…');
    await runSync(true);
  }

  async function runSync(showToast: boolean) {
    const sinceISO = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const workouts = await getWorkoutsSince(sinceISO);
    if (!workouts.length) {
      if (showToast) setStatus('No workouts in the last 30 days.');
      stampSync();
      return;
    }

    let synced = 0;
    let prsCreated = 0;
    for (const w of workouts) {
      try {
        await postManualWorkout({
          client_id: 'apple-' + w.id,
          workout_type: w.activityName,
          started_at: w.start,
          duration_s: Math.round((w.duration || 0) * 60),
          distance_m: w.distance ? Math.round(w.distance) : null,
          calories: w.calories ? Math.round(w.calories) : null,
          raw: { source: 'apple_health', sourceName: w.sourceName, activityId: w.activityId },
        });
        synced++;

        const prSlug = matchPrSlug(w);
        if (prSlug && w.duration > 0) {
          try {
            await addPr({
              pr_type: prSlug,
              value_seconds: Math.round(w.duration * 60),
              recorded_at: w.start,
              notes: `Apple Health · ${w.sourceName}`,
            });
            prsCreated++;
          } catch {
            // Non-fatal: wearable workout still saved.
          }
        }
      } catch {
        // Backend dedup / network blip — skip and move on.
      }
    }

    stampSync();
    qc.invalidateQueries({ queryKey: ['prs'] });
    if (showToast) {
      setStatus(
        `Synced ${synced} workout${synced === 1 ? '' : 's'}${
          prsCreated ? ` · ${prsCreated} new PR${prsCreated === 1 ? '' : 's'}` : ''
        }.`
      );
    }
  }

  function stampSync() {
    const now = new Date().toISOString();
    prefs.set(K_LAST_SYNC, now);
    setLastSync(now);
  }

  function disconnect() {
    Alert.alert(
      'Disconnect Apple Health?',
      'ATP will stop reading your workouts. Your existing data stays. You can reconnect any time.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Disconnect',
          style: 'destructive',
          onPress: () => {
            prefs.delete(K_CONNECTED);
            prefs.delete(K_LAST_SYNC);
            setConnected(false);
            setLastSync(null);
            setStatus('Disconnected. Toggle it back on any time.');
          },
        },
      ]
    );
  }

  const syncMut = useMutation({
    mutationFn: () => runSync(true),
  });

  return (
    <SafeAreaView className="flex-1 bg-atp-black" edges={['top']}>
      <View className="px-5 pt-2 pb-3 flex-row items-center border-b border-white/5">
        <Pressable onPress={() => router.back()} className="py-2 -ml-2 px-2">
          <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.white }} className="text-lg">←</Text>
        </Pressable>
        <Text style={{ fontFamily: fontFamily.displayBlack, color: colors.white }} className="text-lg uppercase ml-2">
          Apple Health
        </Text>
      </View>

      <ScrollView contentContainerStyle={{ padding: 20 }}>
        {Platform.OS !== 'ios' ? (
          <View className="p-4 bg-atp-dark-2 border border-white/10 rounded-atp-lg">
            <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.white }} className="text-base mb-2">
              iOS only (for now)
            </Text>
            <Text style={{ fontFamily: fontFamily.body, color: colors.light }} className="text-sm">
              Apple Health lives on iPhone. We're building the Google Health
              equivalent for Android next — it'll pull from your Pixel Watch,
              Fitbit (via Google), Samsung Health and more.
            </Text>
          </View>
        ) : !supported ? (
          <View className="p-4 bg-atp-dark-2 border border-white/10 rounded-atp-lg">
            <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.white }} className="text-base mb-2">
              Apple Health unavailable
            </Text>
            <Text style={{ fontFamily: fontFamily.body, color: colors.light }} className="text-sm">
              HealthKit isn't available on this device. If you're testing in
              Expo Go, HealthKit needs a dev build — once ATP ships 1.1.2 to
              TestFlight, this screen will light up.
            </Text>
          </View>
        ) : !connected ? (
          <>
            <Text style={{ fontFamily: fontFamily.body, color: colors.light }} className="text-sm leading-6">
              Let ATP read your workouts from Apple Health so your Personal
              Records update automatically whenever you run a 5K, Half,
              Marathon or Hyrox. We read workouts, distance, heart rate and
              active energy — nothing else. Your weekly tribe stats stay
              accurate without you logging anything by hand.
            </Text>

            <View className="mt-5 p-4 bg-atp-green/5 border border-atp-green/20 rounded-atp-lg">
              <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.green }} className="text-xs uppercase tracking-widest mb-2">
                What we read
              </Text>
              <Text style={{ fontFamily: fontFamily.body, color: colors.light }} className="text-sm">
                · Workouts (type, time, distance)
                {'\n'}· Heart rate (avg + max per workout)
                {'\n'}· Distance walked / ran / cycled
                {'\n'}· Active energy
              </Text>
            </View>

            <Pressable
              onPress={connect}
              className="mt-6 bg-atp-green rounded-atp py-4 items-center active:opacity-80"
            >
              <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.white }} className="text-sm uppercase tracking-widest">
                Connect Apple Health
              </Text>
            </Pressable>

            {status ? (
              <Text style={{ fontFamily: fontFamily.body, color: colors.muted }} className="text-xs mt-3 text-center">
                {status}
              </Text>
            ) : null}
          </>
        ) : (
          <>
            <View className="p-4 bg-atp-green/10 border border-atp-green/40 rounded-atp-lg">
              <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.green }} className="text-sm uppercase tracking-widest">
                Connected
              </Text>
              <Text style={{ fontFamily: fontFamily.body, color: colors.light }} className="text-xs mt-1">
                Last sync: {lastSync ? new Date(lastSync).toLocaleString() : '—'}
              </Text>
            </View>

            <Pressable
              onPress={() => syncMut.mutate()}
              disabled={syncMut.isPending}
              className="mt-4 bg-atp-green rounded-atp py-3 items-center active:opacity-80"
            >
              <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.white }} className="text-sm uppercase tracking-widest">
                {syncMut.isPending ? 'Syncing…' : 'Sync now'}
              </Text>
            </Pressable>

            {status ? (
              <Text style={{ fontFamily: fontFamily.body, color: colors.muted }} className="text-xs mt-3 text-center">
                {status}
              </Text>
            ) : null}

            <Pressable onPress={disconnect} className="mt-6 py-3 items-center">
              <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.muted }} className="text-xs uppercase tracking-widest">
                Disconnect Apple Health
              </Text>
            </Pressable>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
