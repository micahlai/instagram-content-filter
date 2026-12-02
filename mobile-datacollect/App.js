import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, AppState, BackHandler, Linking, Modal, Platform, Pressable,
  StyleSheet, Text, TextInput, View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { requireOptionalNativeModule } from 'expo';
import { randomUUID } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { captureScript } from './capture';
import { createOutbox } from './outbox';

const INSTAGRAM = { uri: 'https://www.instagram.com/' };
const PRODUCTION_ORIGIN = 'https://reel-ml-filter.micahlai.com';
const CONFIGURED_ORIGIN = process.env.EXPO_PUBLIC_COLLECTION_ORIGIN || PRODUCTION_ORIGIN;
const HOSTS = new Set(['instagram.com', 'www.instagram.com']);
const CONSENT_KEY = 'reel-ratings:consent';
const SESSION_KEY = 'reel-ratings.app-attest-token';
const ID_KEY = 'reel-ratings:installation';
const AUTO_ENROLL = Platform.OS === 'ios' && process.env.EXPO_PUBLIC_TESTFLIGHT_ENROLLMENT === '1';
const reelId = /^[A-Za-z0-9_-]{3,32}$/;
const ratingLabels = ['Absolute brainrot', 'Mostly low quality', 'Mixed', 'Mostly good', 'Good content'];
const emptyEvidence = {
  frames: [], audio_wav: null, audio_status: 'unavailable',
  audio_source: null, audio_start_seconds: null,
  player_muted: null, video_duration_seconds: null, capture_ms: null,
};

function instagramUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && HOSTS.has(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

async function post(path, invite, payload, signal) {
  const origin = new URL(CONFIGURED_ORIGIN);
  if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('Invalid collection origin');
  const request = new AbortController();
  const stop = () => request.abort();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  const timeout = setTimeout(stop, 35000);
  try {
    const headers = invite ? { Authorization: 'Bearer ' + invite } : {};
    if (payload) headers['Content-Type'] = 'application/json';
    return await fetch(new URL(path, origin).href, {
      method: 'POST', headers, body: payload && JSON.stringify(payload),
      signal: request.signal, redirect: 'error', credentials: 'omit',
    });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', stop);
  }
}

function evidencePayload(candidate) {
  if (!candidate) return emptyEvidence;
  const { frames, audio_wav, audio_status, audio_source, audio_start_seconds,
    player_muted, video_duration_seconds, capture_ms } = candidate;
  return { frames, audio_wav, audio_status, audio_source, audio_start_seconds,
    player_muted, video_duration_seconds, capture_ms };
}

async function enroll(installationId) {
  const module = requireOptionalNativeModule('ReelAppAttest');
  if (!module) throw new Error('App verification requires an iPhone TestFlight build.');
  const identity = { installation_id: installationId };
  const issued = await post('/v1/enrollment/challenge', null, identity);
  if (!issued.ok) throw new Error('Enrollment unavailable');
  const { challenge } = await issued.json();
  if (typeof challenge !== 'string') throw new Error('Enrollment unavailable');
  const attestation = await module.attest(challenge);
  const completed = await post('/v1/enrollment/complete', null, { ...identity, challenge, ...attestation });
  if (!completed.ok) throw new Error('App verification failed');
  const { token } = await completed.json();
  if (typeof token !== 'string' || !/^rra_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Enrollment unavailable');
  return token;
}

function Participation({ onContinue, onBrowse }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);

  async function join() {
    const invite = code.trim();
    if ((!AUTO_ENROLL && !invite) || working) return;
    setWorking(true);
    setError('');
    try {
      await onContinue(invite);
    } catch {
      setError(AUTO_ENROLL
        ? 'Could not verify this installation. Try again or browse Instagram.'
        : 'Check your invite code and connection, then try again.');
    } finally {
      setWorking(false);
    }
  }

  return <SafeAreaView style={styles.landing}>
    <View style={styles.form}>
      <Text accessibilityRole="header" style={styles.heading}>Reel Ratings</Text>
      <Text style={styles.intro}>Rate Reels as you browse Instagram.</Text>
      <Text style={styles.body}>
        If you join, tapping a rating sends the Reel ID, your rating, available frames and audio samples,
        and capture details to the research server. The server keeps the resulting model vectors and rating data.
        You can pause collection anytime from the rating control.
      </Text>
      {!AUTO_ENROLL && <TextInput
        accessibilityLabel="Pilot invite code"
        autoCapitalize="none" autoCorrect={false} secureTextEntry maxLength={256}
        placeholder="Pilot invite code" placeholderTextColor="#99a5a5"
        value={code} onChangeText={setCode} onSubmitEditing={join}
        style={styles.input} editable={!working}
      />}
      {error ? <Text accessibilityLiveRegion="polite" style={styles.error}>{error}</Text> : null}
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: working || (!AUTO_ENROLL && !code.trim()) }}
        disabled={working || (!AUTO_ENROLL && !code.trim())} onPress={join}
        style={[styles.primary, (working || (!AUTO_ENROLL && !code.trim())) && styles.disabled]}>
        <Text style={styles.primaryText}>{working ? 'Joining…' : 'Join the pilot'}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" disabled={working} onPress={onBrowse} style={styles.link}>
        <Text style={styles.linkText}>Browse Instagram</Text>
      </Pressable>
    </View>
  </SafeAreaView>;
}

function RatingBar({ current, score, busy, notice, onRate, onPause }) {
  return <View pointerEvents="box-none" style={styles.ribbon}>
    <View style={styles.ratingCard}>
      <View style={styles.ratingTitleRow}>
        <Text accessibilityRole="header" style={styles.ratingTitle}>Rate this Reel</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Pause collection"
          onPress={onPause} style={styles.pause}>
          <Text style={styles.pauseText}>Pause</Text>
        </Pressable>
      </View>
      <View style={styles.scale}>
        {ratingLabels.map((label, index) => {
          const value = index + 1;
          return <Pressable key={value} accessibilityRole="button"
            accessibilityLabel={`${value}, ${label}`}
            accessibilityState={{ selected: score === value, disabled: busy || !current }}
            disabled={busy || !current} onPress={() => onRate(value)}
            style={[styles.step, score === value && styles.selectedStep]}>
            <Text style={[styles.stepText, score === value && styles.selectedText]}>{value}</Text>
          </Pressable>;
        })}
      </View>
      <View style={styles.anchors}>
        <Text style={styles.anchor}>Absolute brainrot</Text>
        <Text style={styles.anchor}>Good content</Text>
      </View>
      {notice ? <Text accessibilityLiveRegion="polite" style={styles.notice}>{notice}</Text> : null}
    </View>
  </View>;
}

function Browser() {
  const web = useRef(null);
  const history = useRef(false);
  const inviteRef = useRef('');
  const installation = useRef('');
  const pending = useRef(null);
  const currentRef = useRef(null);
  const ratings = useRef(new Map());
  const [consent, setConsent] = useState(null);
  const [current, setCurrent] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [paused, setPaused] = useState(false);
  const [joining, setJoining] = useState(false);
  const queue = useRef(null);

  if (!queue.current) {
    queue.current = createOutbox({
      storage: AsyncStorage,
      async deliver(record, signal) {
        const response = await post('/v1/ratings', inviteRef.current, record, signal);
        if (response.ok) return 'sent';
        if (response.status === 401) return 'invite';
        return response.status >= 500 || [408, 429].includes(response.status) ? 'retry' : 'rejected';
      },
      onEvent(event) {
        if (event.type === 'invite') {
          setNotice('Session expired. Rejoin to send your queued ratings.');
          setJoining(true);
        }
        if (event.type === 'rejected') {
          if (ratings.current.get(event.record.reel_id)?.submission_id === event.record.submission_id) {
            ratings.current.delete(event.record.reel_id);
          }
          setNotice('A rating could not be sent. You can rate that Reel again.');
        }
      },
    });
  }

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const [previousId, saved] = await Promise.all([
          AsyncStorage.getItem(ID_KEY), AsyncStorage.getItem(CONSENT_KEY),
        ]);
        if (!active) return;
        installation.current = previousId || randomUUID();
        if (!previousId) await AsyncStorage.setItem(ID_KEY, installation.current);
        if (!active) return;
        const credential = saved === 'attested' ? await SecureStore.getItemAsync(SESSION_KEY)
          : !AUTO_ENROLL && saved !== 'browse' ? saved : null;
        if (!active) return;
        if (credential) {
          inviteRef.current = credential;
          setConsent('participating');
          queue.current.start();
        } else {
          if (saved === 'browse') {
            await queue.current.clear();
            if (active) setPaused(true);
          }
          if (active) setConsent(saved === 'browse' ? 'browse' : null);
        }
      } catch {
        if (active) setConsent('browse');
      }
    }
    void load();
    const foreground = AppState.addEventListener('change', state => {
      if (state === 'active' && inviteRef.current) queue.current.start();
    });
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!web.current || !history.current) return false;
      web.current.goBack();
      return true;
    });
    return () => {
      active = false;
      foreground.remove();
      back.remove();
      clearTimeout(pending.current?.timeout);
      queue.current.stop();
    };
  }, []);

  useEffect(() => {
    if (consent === 'participating') web.current?.injectJavaScript(captureScript);
    if (consent === 'browse') web.current?.injectJavaScript('window.reelRatings?.stop(); true;');
  }, [consent]);

  async function join(invite) {
    if (!installation.current) {
      installation.current = randomUUID();
      await AsyncStorage.setItem(ID_KEY, installation.current);
    }
    const credential = AUTO_ENROLL ? await enroll(installation.current) : invite;
    if (AUTO_ENROLL) {
      await SecureStore.setItemAsync(SESSION_KEY, credential);
    } else {
      const response = await post('/v1/invite', credential);
      if (!response.ok) throw new Error('Invite verification failed');
    }
    await AsyncStorage.setItem(CONSENT_KEY, AUTO_ENROLL ? 'attested' : credential);
    inviteRef.current = credential;
    setJoining(false);
    setPaused(false);
    setNotice('');
    setConsent('participating');
    queue.current.start();
  }

  async function pause() {
    inviteRef.current = '';
    setPaused(true);
    setConsent('browse');
    setCurrent(null);
    currentRef.current = null;
    ratings.current.clear();
    clearTimeout(pending.current?.timeout);
    pending.current = null;
    setBusy(false);
    setNotice('');
    await Promise.allSettled([
      AsyncStorage.setItem(CONSENT_KEY, 'browse'),
      queue.current.clear(),
      ...(Platform.OS === 'ios' ? [SecureStore.deleteItemAsync(SESSION_KEY)] : []),
    ]);
  }

  async function finishRating(request, evidence) {
    if (pending.current !== request) return;
    clearTimeout(request.timeout);
    pending.current = null;
    try {
      const queued = await queue.current.enqueue({
        ...request.record,
        ...evidencePayload(evidence),
      });
      if (!inviteRef.current) return;
      if (queued) {
        ratings.current.set(request.record.reel_id, request.record);
        if (ratings.current.size > 200) ratings.current.delete(ratings.current.keys().next().value);
      } else {
        setNotice('Uploads are pending. Try rating again when connected.');
      }
    } catch {
      if (inviteRef.current) setNotice('Could not save that rating. Try again.');
    } finally {
      setBusy(false);
    }
  }

  function startRating(value) {
    if (!currentRef.current || !inviteRef.current || pending.current || busy) return;
    const { id, token } = currentRef.current;
    if (ratings.current.get(id)?.rating === value) return;
    const requestId = randomUUID();
    const request = {
      requestId,
      record: {
        schema_version: 1, installation_id: installation.current, submission_id: requestId,
        reel_id: id, rating: value, platform: Platform.OS, rated_at_ms: Date.now(),
      },
    };
    pending.current = request;
    request.timeout = setTimeout(() => {
      if (pending.current !== request) return;
      pending.current = null;
      setBusy(false);
      setNotice('The Reel changed before the rating could be saved.');
    }, 2500);
    setBusy(true);
    setNotice('');
    web.current?.injectJavaScript(
      `window.reelRatings?.rate(${JSON.stringify({ requestId, reelId: id, token })}); true;`
    );
  }

  function onMessage({ nativeEvent }) {
    if (!inviteRef.current || !instagramUrl(nativeEvent.url) || nativeEvent.data.length > 1_010_000) return;
    let message;
    try { message = JSON.parse(nativeEvent.data); } catch { return; }
    if (message?.type === 'current') {
      const next = typeof message.reelId === 'string' && reelId.test(message.reelId)
        && Number.isSafeInteger(message.token) ? { id: message.reelId, token: message.token } : null;
      currentRef.current = next;
      setCurrent(next);
      return;
    }
    const request = pending.current;
    if (message?.type !== 'rating' || !request || message.requestId !== request.requestId) return;
    if (message.stale) {
      clearTimeout(request.timeout);
      pending.current = null;
      setBusy(false);
      setNotice('The Reel changed. Tap a rating again to rate the current Reel.');
      return;
    }
    void finishRating(request, message.evidence);
  }

  function openOutside(url) {
    if (typeof url === 'string' && /^https:\/\//i.test(url)) {
      void Linking.openURL(url).catch(() => {});
    }
  }

  if (!consent) {
    return <Participation onContinue={join} onBrowse={() => void pause()} />;
  }

  return <SafeAreaView style={styles.screen}>
    <WebView ref={web} source={INSTAGRAM} style={styles.browser}
      originWhitelist={['*']}
      onShouldStartLoadWithRequest={request => {
        if (request.isTopFrame === false) return /^https:\/\//i.test(request.url);
        if (instagramUrl(request.url)) return true;
        if (request.navigationType === 'click') openOutside(request.url);
        return false;
      }}
      onOpenWindow={({ nativeEvent }) => {
        const url = instagramUrl(nativeEvent.targetUrl);
        if (url) web.current?.injectJavaScript(`location.assign(${JSON.stringify(url.href)}); true;`);
        else openOutside(nativeEvent.targetUrl);
      }}
      injectedJavaScript={consent === 'participating' ? captureScript : undefined}
      onMessage={onMessage}
      onLoadStart={() => {
        currentRef.current = null;
        setCurrent(null);
      }}
      onNavigationStateChange={state => {
        history.current = state.canGoBack;
        const url = instagramUrl(state.url);
        if (!url || !/^\/reels?(?:\/|$)/.test(url.pathname)) {
          currentRef.current = null;
          setCurrent(null);
        }
      }}
      allowsInlineMediaPlayback
      allowsBackForwardNavigationGestures
      mediaPlaybackRequiresUserAction={false}
      startInLoadingState
      renderLoading={() => <View style={styles.loading}><ActivityIndicator accessibilityLabel="Loading Instagram" /></View>}
    />
    {consent === 'participating' && current && <RatingBar current={current} busy={busy}
      score={ratings.current.get(current.id)?.rating} notice={notice} onRate={startRating} onPause={() => void pause()} />}
    {paused && <View pointerEvents="box-none" style={styles.resume}>
      <Pressable accessibilityRole="button" style={styles.pause} onPress={() => setJoining(true)}>
        <Text style={styles.pauseText}>Join ratings</Text>
      </Pressable>
    </View>}
    <Modal visible={joining} animationType="slide" onRequestClose={() => setJoining(false)}>
      <Participation onContinue={join} onBrowse={() => setJoining(false)} />
    </Modal>
  </SafeAreaView>;
}

export default function App() {
  return <SafeAreaProvider><Browser /></SafeAreaProvider>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#080d0e' },
  browser: { flex: 1, backgroundColor: '#080d0e' },
  loading: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', backgroundColor: '#080d0e' },
  landing: { flex: 1, justifyContent: 'center', backgroundColor: '#101819', padding: 24 },
  form: { alignSelf: 'center', width: '100%', maxWidth: 420, gap: 14 },
  heading: { color: '#f2f7f5', fontSize: 38, fontWeight: '800', letterSpacing: -1.5 },
  intro: { color: '#d9e8e3', fontSize: 19, fontWeight: '600' },
  body: { color: '#aebeb9', fontSize: 16, lineHeight: 24, marginBottom: 8 },
  input: { minHeight: 50, borderColor: '#53635e', borderWidth: 1, color: '#f2f7f5', borderRadius: 9, paddingHorizontal: 14, fontSize: 16 },
  primary: { minHeight: 48, justifyContent: 'center', alignItems: 'center', backgroundColor: '#96e4cd', borderRadius: 9, paddingHorizontal: 12 },
  primaryText: { fontSize: 16, fontWeight: '800', color: '#10251e' },
  disabled: { opacity: 0.56 },
  link: { minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  linkText: { color: '#dfede8', fontWeight: '600', fontSize: 16 },
  error: { color: '#ffb5a4' },
  ribbon: { position: 'absolute', top: 0, left: 0, right: 0, alignItems: 'center', paddingHorizontal: 12, paddingTop: 8 },
  ratingCard: { width: '100%', maxWidth: 340, gap: 4, backgroundColor: '#101819', borderColor: '#53635e', borderWidth: 1, borderRadius: 12, paddingHorizontal: 10, paddingBottom: 9 },
  ratingTitleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingLeft: 4 },
  ratingTitle: { color: '#f2f7f5', fontWeight: '700', fontSize: 15 },
  pause: { minHeight: 44, paddingHorizontal: 9, justifyContent: 'center' },
  pauseText: { color: '#96e4cd', fontSize: 13, fontWeight: '700' },
  scale: { flexDirection: 'row', gap: 5 },
  step: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 7, backgroundColor: '#263533' },
  selectedStep: { backgroundColor: '#96e4cd' },
  stepText: { color: '#f2f7f5', fontSize: 16, fontWeight: '800', fontVariant: ['tabular-nums'] },
  selectedText: { color: '#10251e' },
  anchors: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 3, gap: 10 },
  anchor: { color: '#c4d4cf', fontSize: 11, flexShrink: 1 },
  notice: { color: '#ffccb4', fontSize: 12, paddingHorizontal: 3, paddingTop: 2 },
  resume: { position: 'absolute', top: 2, right: 12, backgroundColor: '#101819', borderRadius: 9 },
});
