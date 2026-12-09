/**
 * Personal Records screen. One card per activity with current best +
 * expandable history. "+ Add PR" opens an inline form (time or reps
 * depending on the activity). Mirrors profile.html's Records tab.
 *
 * Future: Garmin / HealthKit will write entries with source='wearable'
 * via the backend, and this screen will show them with a small badge.
 */
import { useMemo, useState } from 'react';
import { Alert, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { colors, fontFamily } from '@/lib/theme/tokens';
import { getProfile } from '@/lib/api/members';
import {
  addPr,
  deletePr,
  formatTime,
  listMemberPrs,
  parseTime,
  type PrEntry,
  type PrType,
} from '@/lib/api/prs';

export default function Records() {
  const qc = useQueryClient();
  const profileQ = useQuery({
    queryKey: ['profile'],
    queryFn: () => getProfile().then((r) => r.member),
  });
  const memberId = profileQ.data?.id != null ? String(profileQ.data.id) : undefined;

  const prQ = useQuery({
    queryKey: ['prs', memberId],
    queryFn: () => listMemberPrs(memberId as string),
    enabled: !!memberId,
  });

  const [editing, setEditing] = useState(false);
  const [selectedSlug, setSelectedSlug] = useState<string>('');
  const [timeInput, setTimeInput] = useState('');
  const [repsInput, setRepsInput] = useState('');
  const [dateInput, setDateInput] = useState('');
  const [notesInput, setNotesInput] = useState('');

  const types = prQ.data?.types || [];
  const entries = prQ.data?.entries || [];
  const best = prQ.data?.best || {};

  const selectedType = useMemo(
    () => types.find((t) => t.slug === selectedSlug) || types[0],
    [types, selectedSlug]
  );

  const historyByType = useMemo(() => {
    const out: Record<string, PrEntry[]> = {};
    for (const e of entries) {
      (out[e.pr_type] = out[e.pr_type] || []).push(e);
    }
    return out;
  }, [entries]);

  const addMut = useMutation({
    mutationFn: addPr,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['prs', memberId] });
      setEditing(false);
      setTimeInput('');
      setRepsInput('');
      setNotesInput('');
    },
    onError: (err: any) => Alert.alert('Could not save PR', err?.message || 'Try again.'),
  });

  const delMut = useMutation({
    mutationFn: deletePr,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['prs', memberId] }),
    onError: (err: any) => Alert.alert('Could not delete', err?.message || 'Try again.'),
  });

  function openForm(slug?: string) {
    if (!types.length) return;
    const s = slug || selectedSlug || types[0]!.slug;
    setSelectedSlug(s);
    const today = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    setDateInput(`${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`);
    setTimeInput('');
    setRepsInput('');
    setNotesInput('');
    setEditing(true);
  }

  function save() {
    if (!selectedType) return;
    const base: any = { pr_type: selectedType.slug };
    if (selectedType.unit === 'time') {
      const secs = parseTime(timeInput);
      if (!secs || secs <= 0) {
        Alert.alert('Enter a valid time', 'Use mm:ss or h:mm:ss (e.g. 22:40 or 1:45:30).');
        return;
      }
      base.value_seconds = secs;
    } else {
      const reps = parseInt(repsInput, 10);
      if (!(reps > 0)) {
        Alert.alert('Enter reps', 'Must be a positive whole number.');
        return;
      }
      base.value_reps = reps;
    }
    if (dateInput) base.recorded_at = dateInput;
    const trimmedNotes = notesInput.trim();
    if (trimmedNotes) base.notes = trimmedNotes;
    addMut.mutate(base);
  }

  function confirmDelete(id: string) {
    Alert.alert('Delete PR entry?', 'This cannot be undone.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => delMut.mutate(id) },
    ]);
  }

  return (
    <SafeAreaView className="flex-1 bg-atp-black" edges={['top']}>
      <View className="px-5 pt-2 pb-3 flex-row items-center justify-between border-b border-white/5">
        <View className="flex-row items-center">
          <Pressable onPress={() => router.back()} className="py-2 -ml-2 px-2">
            <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.white }} className="text-lg">←</Text>
          </Pressable>
          <Text style={{ fontFamily: fontFamily.displayBlack, color: colors.white }} className="text-lg uppercase ml-2">
            Personal Records
          </Text>
        </View>
        <Pressable
          onPress={() => (editing ? setEditing(false) : openForm())}
          className="bg-atp-green/15 border border-atp-green/40 rounded-atp px-3 py-2"
        >
          <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.green }} className="text-xs uppercase tracking-widest">
            {editing ? 'Cancel' : '+ Add PR'}
          </Text>
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: 48 }}>
        {editing && selectedType && (
          <View className="mx-5 mt-4 p-4 bg-atp-green/5 border border-atp-green/20 rounded-atp-lg">
            <Text style={{ fontFamily: fontFamily.body, color: colors.muted }} className="text-xs mb-1">
              Activity
            </Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} className="-mx-1 mb-3">
              {types.map((t) => (
                <Pressable
                  key={t.slug}
                  onPress={() => setSelectedSlug(t.slug)}
                  className={`mx-1 px-3 py-2 rounded-atp border ${
                    t.slug === selectedType.slug ? 'bg-atp-green/20 border-atp-green/60' : 'bg-atp-dark-2 border-white/10'
                  }`}
                >
                  <Text
                    style={{ fontFamily: fontFamily.bodyBold, color: t.slug === selectedType.slug ? colors.green : colors.white }}
                    className="text-xs"
                  >
                    {t.icon} {t.name}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>

            <Text style={{ fontFamily: fontFamily.body, color: colors.muted }} className="text-xs mb-1">
              Date
            </Text>
            <TextInput
              value={dateInput}
              onChangeText={setDateInput}
              placeholder="YYYY-MM-DD"
              placeholderTextColor={colors.muted}
              className="bg-atp-dark-2 border border-white/10 rounded-atp px-3 py-2 mb-3"
              style={{ color: colors.white, fontFamily: fontFamily.body }}
              autoCapitalize="none"
            />

            {selectedType.unit === 'time' ? (
              <>
                <Text style={{ fontFamily: fontFamily.body, color: colors.muted }} className="text-xs mb-1">
                  Time (mm:ss or h:mm:ss)
                </Text>
                <TextInput
                  value={timeInput}
                  onChangeText={setTimeInput}
                  placeholder="e.g. 22:40 or 1:45:30"
                  placeholderTextColor={colors.muted}
                  className="bg-atp-dark-2 border border-white/10 rounded-atp px-3 py-2 mb-3"
                  style={{ color: colors.white, fontFamily: fontFamily.body }}
                  autoCapitalize="none"
                  keyboardType="numbers-and-punctuation"
                />
              </>
            ) : (
              <>
                <Text style={{ fontFamily: fontFamily.body, color: colors.muted }} className="text-xs mb-1">
                  Reps
                </Text>
                <TextInput
                  value={repsInput}
                  onChangeText={setRepsInput}
                  placeholder="e.g. 45"
                  placeholderTextColor={colors.muted}
                  className="bg-atp-dark-2 border border-white/10 rounded-atp px-3 py-2 mb-3"
                  style={{ color: colors.white, fontFamily: fontFamily.body }}
                  keyboardType="number-pad"
                />
              </>
            )}

            <Text style={{ fontFamily: fontFamily.body, color: colors.muted }} className="text-xs mb-1">
              Notes (optional)
            </Text>
            <TextInput
              value={notesInput}
              onChangeText={setNotesInput}
              placeholder="Where, how, who with…"
              placeholderTextColor={colors.muted}
              maxLength={200}
              className="bg-atp-dark-2 border border-white/10 rounded-atp px-3 py-2 mb-4"
              style={{ color: colors.white, fontFamily: fontFamily.body }}
            />

            <Pressable
              onPress={save}
              disabled={addMut.isPending}
              className="bg-atp-green rounded-atp py-3 items-center active:opacity-80"
            >
              <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.white }} className="text-sm uppercase tracking-widest">
                {addMut.isPending ? 'Saving…' : 'Save PR'}
              </Text>
            </Pressable>
          </View>
        )}

        {prQ.isLoading && (
          <Text style={{ color: colors.muted, fontFamily: fontFamily.body }} className="px-5 mt-6 text-sm">
            Loading records…
          </Text>
        )}

        {!prQ.isLoading &&
          types.map((t: PrType) => {
            const b = best[t.slug];
            const hist = historyByType[t.slug] || [];
            const value = b
              ? t.unit === 'time'
                ? formatTime(b.value_seconds)
                : `${b.value_reps} reps`
              : '—';
            const distance = t.distance ? ` · ${t.distance}` : '';

            return (
              <View key={t.slug} className="mx-5 mt-3 p-4 bg-atp-dark-2 border border-white/10 rounded-atp-lg">
                <View className="flex-row items-center justify-between">
                  <Text
                    style={{ fontFamily: fontFamily.bodyBold, color: colors.white }}
                    className="text-sm"
                  >
                    {t.icon} {t.name}
                    <Text style={{ color: colors.muted, fontFamily: fontFamily.body }} className="text-xs">
                      {distance}
                    </Text>
                  </Text>
                  <Pressable onPress={() => openForm(t.slug)} className="px-2 py-1">
                    <Text style={{ fontFamily: fontFamily.bodyBold, color: colors.green }} className="text-xs">
                      + Add
                    </Text>
                  </Pressable>
                </View>
                <Text
                  style={{ fontFamily: fontFamily.displayBlack, color: colors.green }}
                  className="text-3xl mt-1"
                >
                  {value}
                </Text>
                <Text style={{ fontFamily: fontFamily.body, color: colors.muted }} className="text-xs">
                  {b ? new Date(b.recorded_at).toLocaleDateString() : 'No PR yet'}
                </Text>
                {hist.length > 0 && (
                  <View className="mt-3 pt-3 border-t border-white/5">
                    {hist.slice(0, 6).map((e) => (
                      <View
                        key={e.id}
                        className="flex-row items-center justify-between py-1"
                      >
                        <View className="flex-1">
                          <Text style={{ fontFamily: fontFamily.body, color: colors.white }} className="text-xs">
                            {t.unit === 'time' ? formatTime(e.value_seconds) : `${e.value_reps} reps`}
                            <Text style={{ color: colors.muted }}>  ·  {new Date(e.recorded_at).toLocaleDateString()}</Text>
                          </Text>
                          {e.notes ? (
                            <Text style={{ color: colors.muted, fontFamily: fontFamily.body }} className="text-xs mt-0.5">
                              {e.notes}
                            </Text>
                          ) : null}
                        </View>
                        <Pressable onPress={() => confirmDelete(e.id)} className="px-2">
                          <Text style={{ color: colors.muted, fontFamily: fontFamily.body }} className="text-base">
                            ✕
                          </Text>
                        </Pressable>
                      </View>
                    ))}
                    {hist.length > 6 && (
                      <Text style={{ color: colors.muted, fontFamily: fontFamily.body }} className="text-xs mt-1">
                        + {hist.length - 6} more
                      </Text>
                    )}
                  </View>
                )}
              </View>
            );
          })}
      </ScrollView>
    </SafeAreaView>
  );
}
