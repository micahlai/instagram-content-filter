import React, { useEffect, useRef, useState } from 'react';
import {
  AppState, Modal, Pressable, ScrollView, StatusBar, StyleSheet, Switch, Text, TextInput, View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { VideoView, useVideoPlayer } from 'expo-video';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DEFAULTS, validSettings, advance } from './policy';

const STORAGE_KEY = 'reels-companion/policy-v1';
const clip = require('./assets/sample.mp4');
const reels = [
  { title: 'Behind the lens', caption: 'How to light a scene with one lamp.', classification: { verdict: 'allow', margin: 0.05 } },
  { title: 'A viral reaction', caption: 'A repost from the explore feed.', classification: { verdict: 'skip' } },
  { title: 'Sketchbook', caption: 'Building a portrait with charcoal.', classification: { verdict: 'allow', margin: 0.022 } },
  { title: 'Morning reading', caption: 'A reflection on the Sermon on the Mount.', classification: { verdict: 'allow', margin: 0.07 } },
];
const tabs = ['Home', 'Messages', 'Reels'];
const sharedFixtureIndex = 1;

function Button({ children, onPress, active, outline = false }) {
  return <Pressable accessibilityRole="button" accessibilityState={active === undefined ? {} : { selected: active }}
    onPress={onPress} style={[styles.button, (outline || active === false) && styles.outline]}>
    <Text style={[styles.buttonText, (outline || active === false) && styles.light]}>{children}</Text>
  </Pressable>;
}

function Player() {
  const player = useVideoPlayer(clip, instance => {
    instance.loop = true;
    instance.play();
  });
  return <VideoView player={player} style={styles.video} contentFit="cover" nativeControls={false} pointerEvents="none" />;
}

function Settings({ saved, save, close }) {
  const [draft, setDraft] = useState({
    ...saved, maxReels: String(saved.maxReels), hours: String(saved.hours), seconds: String(saved.seconds),
  });
  const [error, setError] = useState('');
  function change(key, value) {
    setDraft(previous => ({ ...previous, [key]: value }));
  }
  async function submit() {
    const next = {
      ...draft, maxReels: Number(draft.maxReels), hours: Number(draft.hours),
      seconds: draft.seconds.trim() === '' ? NaN : Number(draft.seconds),
    };
    if (!validSettings(next)) {
      setError('Enter 1–500 Reels, 0.1–24 hours, and 0–300 seconds.');
      return;
    }
    try {
      await save(next);
      close();
    } catch {
      setError('Settings could not be saved. Try again.');
    }
  }
  const toggle = (key, label) => <View style={styles.row}>
    <Text style={styles.label}>{label}</Text>
    <Switch accessibilityLabel={label} value={draft[key]} onValueChange={value => change(key, value)}
      trackColor={{ true: '#6477EF' }} />
  </View>;
  const field = (key, label, numeric = false) => <View style={[styles.field, (key === 'maxReels' || key === 'hours') && styles.inlineField]}>
    <Text style={styles.note}>{label}</Text>
    <TextInput accessibilityLabel={label} style={styles.input} value={draft[key]}
      maxLength={numeric ? 8 : 500} keyboardType={numeric ? 'decimal-pad' : 'default'}
      onChangeText={value => change(key, value)} />
  </View>;
  return <Modal visible animationType="slide" onRequestClose={close}>
    <SafeAreaView style={styles.screen}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.settings}>
        <View style={styles.row}><Text style={styles.heading}>Reels settings</Text><Button outline onPress={close}>Cancel</Button></View>
        <View style={styles.section}>
          {toggle('limitEnabled', 'Reel limit')}
          {draft.limitEnabled && <View style={styles.row}>{field('maxReels', 'Maximum Reels', true)}{field('hours', 'Rolling window in hours', true)}</View>}
        </View>
        <View style={styles.section}>
          {toggle('delayEnabled', 'Wait between Reels')}
          {draft.delayEnabled && field('seconds', 'Seconds between Reels', true)}
        </View>
        <View style={styles.section}>
          {toggle('filterEnabled', 'ML content filter')}
          {draft.filterEnabled && <>
            <Text style={styles.note}>Filter strength</Text>
            <View style={styles.actions}>
              <Button active={draft.strength === 'standard'} onPress={() => change('strength', 'standard')}>Standard</Button>
              <Button active={draft.strength === 'strict'} onPress={() => change('strength', 'strict')}>Strict</Button>
            </View>
            <Text style={styles.note}>Strict requires a stronger topic match.</Text>
            {field('blockedKeywords', 'Blocked caption keywords, separated by commas')}
          </>}
        </View>
        {!!error && <Text accessibilityRole="alert" style={styles.note}>{error}</Text>}
        <Button onPress={submit}>Save settings</Button>
      </ScrollView>
    </SafeAreaView>
  </Modal>;
}

function Companion() {
  const [tab, setTab] = useState('Home');
  const [settings, setSettings] = useState(DEFAULTS);
  const [showSettings, setShowSettings] = useState(false);
  const [viewer, setViewer] = useState(null);
  const [status, setStatus] = useState(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [clock, setClock] = useState(Date.now);
  const views = useRef([]);
  const busy = useRef(false);
  const touchY = useRef(null);

  async function load() {
    setLoadError(false);
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        const next = { ...DEFAULTS, ...saved.settings };
        if (validSettings(next)) setSettings(next);
        if (Array.isArray(saved.views)) {
          views.current = saved.views.filter(Number.isFinite).sort((a, b) => a - b);
        }
      }
      setReady(true);
    } catch {
      setLoadError(true);
    }
  }

  useEffect(() => { void load(); }, []);

  useEffect(() => {
    if (status?.status !== 'blocked') return;
    const tick = () => setClock(Date.now());
    const timer = setInterval(tick, 250);
    const subscription = AppState.addEventListener('change', tick);
    return () => { clearInterval(timer); subscription.remove(); };
  }, [status]);

  async function persist(nextSettings, nextViews) {
    if (busy.current) throw new Error('Storage is busy');
    busy.current = true;
    try {
      await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ settings: nextSettings, views: nextViews }));
      views.current = nextViews;
    } finally {
      busy.current = false;
    }
  }

  function openShared(source) {
    if (busy.current) return;
    const result = advance({ settings, views: views.current, now: Date.now(), reels, after: sharedFixtureIndex - 1, shared: true });
    if (result.status !== 'ready') return;
    setStatus(null);
    setViewer({ index: result.index, source });
  }

  async function next(after = viewer?.index ?? -1) {
    if (!ready || busy.current) return;
    const now = Date.now();
    const result = advance({ settings, views: views.current, now, reels, after });
    setClock(now);
    setStatus(result.status === 'ready' ? null : result);
    if (result.status !== 'ready') return;
    try {
      await persist(settings, result.views);
      setTab('Reels');
      setViewer({ index: result.index, source: 'Reels' });
    } catch {
      setStatus({ status: 'storage-error' });
    }
  }

  function navigate(destination) {
    if (busy.current || (destination === tab && viewer?.source === 'Reels')) return;
    setViewer(null);
    setStatus(null);
    setTab(destination);
    if (destination === 'Reels') void next(-1);
  }

  const wait = status?.status === 'blocked' ? Math.max(0, Math.ceil((status.until - clock) / 1000)) : 0;
  const reel = viewer && reels[viewer.index];
  return <SafeAreaView style={styles.screen}>
    <StatusBar barStyle="light-content" />
    <View style={styles.header}>
      <Text style={styles.brand}>Reels Companion</Text>
      {ready && <Button outline onPress={() => { if (!busy.current) setShowSettings(true); }}>Settings</Button>}
    </View>
    <View style={styles.main}>
      {!ready ? <View style={styles.intro}>
        <Text style={styles.note}>{loadError ? 'Could not load your Reels settings.' : 'Loading your Reels settings…'}</Text>
        {loadError && <Button onPress={load}>Try again</Button>}
      </View> : reel ? <>
        <View style={styles.player} onTouchStart={event => { touchY.current = event.nativeEvent.pageY; }}
          onTouchCancel={() => { touchY.current = null; }}
          onTouchEnd={event => {
            if (touchY.current !== null && touchY.current - event.nativeEvent.pageY > 55) void next();
            touchY.current = null;
          }}>
          {!showSettings && <Player key={viewer.index} />}
          <View style={styles.caption}><Text style={styles.note}>{viewer.source}</Text>
            <Text style={styles.heading}>{reel.title}</Text><Text style={styles.light}>{reel.caption}</Text></View>
        </View>
      </> : <View style={styles.intro}>
        <Text style={styles.heading}>{tab}</Text>
        <Text style={styles.note}>Demo content</Text>
        {tab === 'Home' && <Button onPress={() => openShared('Story')}>Watch a Reel from a story</Button>}
        {tab === 'Messages' && <Button onPress={() => openShared('Message')}>Watch a Reel from a message</Button>}
      </View>}
      {ready && (reel || tab === 'Reels') && <View style={styles.controls}>
        {wait > 0 && <Text style={styles.note}>{status.reason === 'limit' ? 'Reel limit reached.' : 'Wait between Reels.'} Next Reel in {wait} s.</Text>}
        {status?.status === 'empty' && <Text style={styles.note}>No more eligible Reels in this demo.</Text>}
        {status?.status === 'storage-error' && <Text style={styles.note}>Could not save this view. Try again.</Text>}
        <Button onPress={() => void next()}>{reel || status?.status === 'empty' ? 'Next Reel' : 'Open Reels'}</Button>
      </View>}
    </View>
    {ready && <View style={styles.navigation}>
      {tabs.map(destination => <Button key={destination} active={destination === tab}
        onPress={() => navigate(destination)}>{destination}</Button>)}
    </View>}
    {showSettings && <Settings saved={settings} close={() => setShowSettings(false)}
      save={async nextSettings => { await persist(nextSettings, views.current); setSettings(nextSettings); setStatus(null); }} />}
  </SafeAreaView>;
}

export default function App() {
  return <SafeAreaProvider><Companion /></SafeAreaProvider>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#161A32' },
  header: { paddingHorizontal: 22, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  brand: { color: '#EAF0FF', fontWeight: '800', fontSize: 21 },
  main: { flex: 1, paddingHorizontal: 22 },
  intro: { flex: 1, justifyContent: 'center', gap: 14, alignItems: 'flex-start' },
  heading: { color: '#EAF0FF', fontSize: 29, fontWeight: '800' },
  note: { color: '#BEC8E8', lineHeight: 21 },
  light: { color: '#EAF0FF', lineHeight: 21 },
  label: { color: '#EAF0FF', fontSize: 17, fontWeight: '700' },
  button: { borderRadius: 12, backgroundColor: '#C7D1FF', minHeight: 46, justifyContent: 'center', paddingHorizontal: 15, paddingVertical: 8 },
  outline: { backgroundColor: '#252C49' },
  buttonText: { color: '#161A32', textAlign: 'center', fontWeight: '700' },
  player: { flex: 1, backgroundColor: '#252C49', borderRadius: 20, overflow: 'hidden' },
  video: { flex: 1 },
  caption: { padding: 16, gap: 3 },
  controls: { gap: 8, paddingVertical: 12 },
  navigation: { flexDirection: 'row', gap: 8, justifyContent: 'center', paddingHorizontal: 12, paddingVertical: 10 },
  settings: { padding: 22, gap: 16 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  actions: { flexDirection: 'row', gap: 10 },
  section: { backgroundColor: '#252C49', padding: 15, gap: 10, borderRadius: 16 },
  field: { gap: 5, minWidth: 0 },
  inlineField: { flex: 1 },
  input: { color: '#EAF0FF', minHeight: 46, borderRadius: 8, backgroundColor: '#161A32', paddingHorizontal: 12 },
});
