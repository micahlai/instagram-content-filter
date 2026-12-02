import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, AppState, BackHandler, Linking, Modal, Platform, Pressable, ScrollView,
  StyleSheet, Text, TextInput, View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { requireOptionalNativeModule } from 'expo';
import { randomUUID } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import captureScript from './capture';
import { createLocalProfile, PANEL_SIZES, REEL_ID, WEB_SCALES, webScaleScript } from './local-profile';
import { createOutbox } from './outbox';
import { BLOCK_CATEGORIES } from '../extension/block-categories';

const INSTAGRAM = { uri: 'https://www.instagram.com/' };
const CONFIGURED_ORIGIN = process.env.EXPO_PUBLIC_COLLECTION_ORIGIN;
const HOSTS = new Set(['instagram.com', 'www.instagram.com']);
const CONSENT_KEY = 'reel-ratings:consent';
const SESSION_KEY = 'reel-ratings.app-attest-token';
const ID_KEY = 'reel-ratings:installation';
const AUTO_ENROLL = Platform.OS === 'ios' && process.env.EXPO_PUBLIC_TESTFLIGHT_ENROLLMENT === '1';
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
  if (!CONFIGURED_ORIGIN) throw new Error('Collection origin is not configured');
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
    player_muted, video_duration_seconds, capture_ms, capture_diagnostics } = candidate;
  return { frames, audio_wav, audio_status, audio_source, audio_start_seconds,
    player_muted, video_duration_seconds, capture_ms, capture_diagnostics };
}

class EnrollmentError extends Error {}

async function enrollmentRequest(path, payload, stage) {
  let response;
  try {
    response = await post(path, null, payload);
  } catch {
    throw new EnrollmentError(`Couldn't reach the collection server (${stage}).`);
  }
  if (!response.ok) {
    throw new EnrollmentError(`The collection server couldn't verify this installation (${stage}-${response.status}).`);
  }
  try {
    return await response.json();
  } catch {
    throw new EnrollmentError(`The collection server returned an unreadable response (${stage}).`);
  }
}

async function enroll(installationId) {
  const module = requireOptionalNativeModule('ReelAppAttest');
  if (!module) throw new EnrollmentError('App verification requires an iPhone TestFlight build (MODULE).');
  const identity = { installation_id: installationId };
  const issued = await enrollmentRequest('/v1/enrollment/challenge', identity, 'CHALLENGE');
  const challenge = issued?.challenge;
  if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    throw new EnrollmentError('The collection server returned an invalid verification challenge (CHALLENGE).');
  }
  const attestation = await module.attest(challenge);
  if (typeof attestation?.key_id !== 'string' || typeof attestation?.attestation !== 'string') {
    const error = attestation?.error;
    const code = typeof error === 'string' && /^(UNSUPPORTED|(KEY|ATTEST)--?\d+)$/.test(error) ? error : 'ATTEST';
    throw new EnrollmentError(`Apple couldn't verify this installation (${code}).`);
  }
  const completed = await enrollmentRequest('/v1/enrollment/complete', {
    ...identity, challenge, ...attestation,
  }, 'VERIFY');
  const token = completed?.token;
  if (typeof token !== 'string' || !/^rra_[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new EnrollmentError('The collection server returned an invalid enrollment token (VERIFY).');
  }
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
    } catch (failure) {
      setError(AUTO_ENROLL
        ? `${failure instanceof EnrollmentError ? failure.message : 'Could not finish setup on this device.'} Try again or browse Instagram.`
        : 'Check your invite code and connection, then try again.');
    } finally {
      setWorking(false);
    }
  }

  return <SafeAreaView style={styles.landing}>
    <View style={styles.form}>
      <Text accessibilityRole="header" style={styles.heading}>Instagram ML Filter Training</Text>
      <Text style={styles.intro}>Rate Reels as you browse Instagram.</Text>
      <Text style={styles.body}>
        If you join, tapping a rating sends the Reel ID, your rating, available frames and audio samples,
        and capture details to the research server. The server may fetch public Reels you rate to fill in missing
        frames or audio. It keeps the resulting model vectors and rating data.
        The app keeps your rating stats on this device. You can pause collection in Settings.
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

function SettingsButton({ onPress }) {
  return <Pressable accessibilityRole="button" onPress={onPress} style={styles.pause}>
    <Text style={styles.pauseText}>Settings</Text>
  </Pressable>;
}

function SettingsSheet({ scale, panelSize, stats, uploadIssue, onScale, onPanelSize, onPause, onClose }) {
  const [error, setError] = useState('');
  const { rated, seen, distribution } = stats;
  const percent = seen ? Math.round(100 * rated / seen) + '%' : '—';

  async function saveSetting(action, value) {
    setError('');
    try {
      await action(value);
    } catch {
      setError('This size could not be saved for next time.');
    }
  }

  return <SafeAreaView style={styles.settingsScreen}>
    <ScrollView contentContainerStyle={styles.settingsScroll}>
      <View style={styles.form} accessibilityViewIsModal>
        <Text accessibilityRole="header" style={styles.heading}>Settings</Text>
        <View style={styles.settingsSection}>
          <Text accessibilityRole="header" style={styles.intro}>WebView size</Text>
          <View accessibilityRole="radiogroup" style={styles.sizeOptions}>
            {WEB_SCALES.map(value => <Pressable key={value} accessibilityRole="radio"
              accessibilityLabel={`WebView size ${value} percent`}
              accessibilityState={{ checked: scale === value }} onPress={() => void saveSetting(onScale, value)}
              style={[styles.step, scale === value && styles.selectedStep]}>
              <Text style={[styles.stepText, scale === value && styles.selectedText]}>{value}%</Text>
            </Pressable>)}
          </View>
        </View>
        <View style={styles.settingsSection}>
          <Text accessibilityRole="header" style={styles.intro}>Rating window size</Text>
          <View accessibilityRole="radiogroup" style={styles.sizeOptions}>
            {PANEL_SIZES.map(size => <Pressable key={size} accessibilityRole="radio"
              accessibilityState={{ checked: panelSize === size }} onPress={() => void saveSetting(onPanelSize, size)}
              style={[styles.step, panelSize === size && styles.selectedStep]}>
              <Text style={[styles.anchor, panelSize === size && styles.selectedText]}>{size}</Text>
            </Pressable>)}
          </View>
          {error ? <Text accessibilityLiveRegion="polite" style={styles.error}>{error}</Text> : null}
        </View>
        <View style={styles.settingsSection}>
          <Text accessibilityRole="header" style={styles.intro}>Your ratings</Text>
          {uploadIssue ? <Text accessibilityLiveRegion="polite" style={styles.notice}>{uploadIssue}</Text> : null}
          <View style={styles.ratingSummary}>
            <View>
              <Text style={styles.statValue}>{rated} of {seen}</Text>
              <Text style={styles.statLabel}>Reels rated / seen</Text>
            </View>
            <View>
              <Text style={styles.statValue}>{percent}</Text>
              <Text style={styles.statLabel}>Rated</Text>
            </View>
          </View>
          <Text accessibilityRole="header" style={styles.ratingTitle}>Rating distribution</Text>
          {[5, 4, 3, 2, 1].map(value => {
            const count = distribution[value - 1];
            const share = rated ? Math.round(100 * count / rated) : 0;
            return <View key={value} accessible
              accessibilityLabel={`${value}, ${ratingLabels[value - 1]}, ${count} ratings, ${share} percent`}
              style={styles.distributionRow}>
              <Text style={styles.distributionScore}>{value}</Text>
              <Text style={styles.distributionLabel}>{ratingLabels[value - 1]}</Text>
              <View style={styles.distributionTrack}>
                <View style={[styles.distributionFill, { width: `${share}%` }]} />
              </View>
              <Text style={styles.distributionCount}>{count}</Text>
            </View>;
          })}
        </View>
        <Pressable accessibilityRole="button" onPress={onClose} style={styles.primary}>
          <Text style={styles.primaryText}>Done</Text>
        </Pressable>
        {onPause && <Pressable accessibilityRole="button" onPress={onPause} style={styles.link}>
          <Text style={styles.linkText}>Pause collection</Text>
        </Pressable>}
      </View>
    </ScrollView>
  </SafeAreaView>;
}

function RatingGuide({ onClose }) {
  return <SafeAreaView style={styles.settingsScreen}>
    <ScrollView contentContainerStyle={styles.settingsScroll}>
      <View style={styles.form} accessibilityViewIsModal>
        <Text accessibilityRole="header" style={styles.heading}>How to rate Reels</Text>
        <Text style={styles.body}>Rate the whole Reel from 1 (Absolute brainrot) to 5 (Good content). Use a lower score when one of these categories is a defining part of the Reel.</Text>
        <View style={styles.settingsSection}>
          {BLOCK_CATEGORIES.map(category => <Text key={category.id} style={styles.linkText}>{category.label}</Text>)}
        </View>
        <Text style={styles.body}>Rate standalone memes low. An incidental joke in substantive content is fine. Use 3 for mixed content and 4 or 5 for good content. Skip if you can’t tell.</Text>
        <Pressable accessibilityRole="button" onPress={onClose} style={styles.primary}>
          <Text style={styles.primaryText}>Done</Text>
        </Pressable>
      </View>
    </ScrollView>
  </SafeAreaView>;
}

function RatingBar({ current, score, busy, notice, panelSize, onRate, onGuide, onSettings }) {
  return <View pointerEvents="box-none" style={styles.ribbon}>
    <View style={[styles.ratingCard, panelSize === 'Compact' && styles.compactCard, panelSize === 'Wide' && styles.wideCard]}>
      <View style={styles.ratingTitleRow}>
        <Text accessibilityRole="header" style={styles.ratingTitle}>Rate this Reel</Text>
        <View style={styles.ratingActions}>
          <SettingsButton onPress={onSettings} />
          <Pressable accessibilityRole="button" accessibilityLabel="How to rate Reels"
            onPress={onGuide} style={styles.pause}>
            <Text style={styles.infoIcon}>i</Text>
          </Pressable>
        </View>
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
      {panelSize !== 'Compact' && <View style={styles.anchors}>
        <Text style={styles.anchor}>Absolute brainrot</Text>
        <Text style={styles.anchor}>Good content</Text>
      </View>}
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
  const profile = useRef(null);
  const [ready, setReady] = useState(false);
  const [consent, setConsent] = useState(null);
  const [current, setCurrent] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [uploadIssue, setUploadIssue] = useState('');
  const [paused, setPaused] = useState(false);
  const [joining, setJoining] = useState(false);
  const [settings, setSettings] = useState(false);
  const [guide, setGuide] = useState(false);
  const [webScale, setWebScale] = useState(WEB_SCALES[0]);
  const [panelSize, setPanelSize] = useState('Standard');
  const queue = useRef(null);

  if (!profile.current) profile.current = createLocalProfile(AsyncStorage);

  if (!queue.current) {
    queue.current = createOutbox({
      storage: AsyncStorage,
      readLegacyRating: Platform.OS === 'ios'
        ? key => requireOptionalNativeModule('ReelAppAttest')?.readLegacyRating?.(key)
        : undefined,
      async deliver(record, signal) {
        let response;
        try {
          response = await post('/v1/ratings', inviteRef.current, record, signal);
        } catch {
          return { type: 'retry', reason: 'Could not reach the collector. Saved ratings will retry.' };
        }
        if (response.ok) return { type: 'sent' };
        if (response.status === 401) return { type: 'invite' };
        const status = response.status;
        if (status >= 500 || [408, 429].includes(status)) {
          return { type: 'retry', reason: `Collector is temporarily unavailable (${status}). Saved ratings will retry.` };
        }
        return { type: 'rejected', reason: `Collector rejected a rating (${status}). You can rate that Reel again.` };
      },
      onEvent(event) {
        if (event.type === 'invite') {
          setNotice('Session expired. Rejoin to send your queued ratings.');
          setUploadIssue('Session expired. Rejoin to send your queued ratings.');
          setJoining(true);
        }
        if (event.type === 'sent') setUploadIssue('');
        if (event.type === 'retry') setUploadIssue(event.reason);
        if (event.type === 'rejected') {
          if (ratings.current.get(event.record.reel_id)?.submission_id === event.record.submission_id) {
            ratings.current.delete(event.record.reel_id);
          }
          setNotice(event.reason);
          setUploadIssue(event.reason);
        }
      },
    });
  }

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const [previousId, saved, savedScale, savedPanelSize] = await Promise.all([
          AsyncStorage.getItem(ID_KEY), AsyncStorage.getItem(CONSENT_KEY),
          profile.current.load().catch(() => WEB_SCALES[0]),
          profile.current.panelSize().catch(() => 'Standard'),
        ]);
        if (!active) return;
        setWebScale(savedScale);
        setPanelSize(savedPanelSize);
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
      } finally {
        if (active) setReady(true);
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

  async function changeWebScale(scale) {
    setWebScale(scale);
    web.current?.injectJavaScript(webScaleScript(scale));
    await profile.current.setScale(scale);
  }

  async function join(invite) {
    if (!installation.current) {
      installation.current = randomUUID();
      await AsyncStorage.setItem(ID_KEY, installation.current);
    }
    const credential = AUTO_ENROLL ? await enroll(installation.current) : invite;
    if (AUTO_ENROLL) {
      try {
        await SecureStore.setItemAsync(SESSION_KEY, credential);
      } catch {
        throw new EnrollmentError("Couldn't save enrollment on this device (KEYCHAIN).");
      }
    } else {
      const response = await post('/v1/invite', credential);
      if (!response.ok) throw new Error('Invite verification failed');
    }
    await AsyncStorage.setItem(CONSENT_KEY, AUTO_ENROLL ? 'attested' : credential);
    inviteRef.current = credential;
    setJoining(false);
    setPaused(false);
    setNotice('');
    setUploadIssue('');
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
    setUploadIssue('');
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
        void profile.current.rate(request.record.reel_id, request.record.rating).catch(() => {});
      } else {
        setNotice('Upload queue is full. Leave the app open to retry saved ratings.');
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
      const next = typeof message.reelId === 'string' && REEL_ID.test(message.reelId)
        && Number.isSafeInteger(message.token) ? { id: message.reelId, token: message.token } : null;
      if (next) void profile.current.see(next.id)?.catch(() => {});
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

  if (!ready) {
    return <View style={styles.loading}><ActivityIndicator accessibilityLabel="Loading app" /></View>;
  }
  if (!consent) {
    return <Participation onContinue={join} onBrowse={() => void pause()} />;
  }

  const showRating = consent === 'participating' && current;
  const openSettings = () => setSettings(true);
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
      injectedJavaScript={webScaleScript(webScale) + (consent === 'participating' ? captureScript : '')}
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
    {showRating ? <RatingBar current={current} busy={busy} panelSize={panelSize}
      score={ratings.current.get(current.id)?.rating} notice={notice} onRate={startRating}
      onGuide={() => setGuide(true)} onSettings={openSettings} /> : <View style={styles.browserActions}>
      {paused && <Pressable accessibilityRole="button" style={styles.pause} onPress={() => setJoining(true)}>
        <Text style={styles.pauseText}>Join ratings</Text>
      </Pressable>}
      <SettingsButton onPress={openSettings} />
    </View>}
    <Modal visible={joining && !settings && !guide} animationType="slide" onRequestClose={() => setJoining(false)}>
      <Participation onContinue={join} onBrowse={() => setJoining(false)} />
    </Modal>
    {settings && <Modal animationType="slide" onRequestClose={() => setSettings(false)}>
      <SettingsSheet scale={webScale} panelSize={panelSize} stats={profile.current.stats()} uploadIssue={uploadIssue}
        onScale={changeWebScale} onPanelSize={async size => {
          setPanelSize(size);
          await profile.current.setPanelSize(size);
        }}
        onPause={consent === 'participating' ? () => {
          setSettings(false);
          void pause();
        } : undefined}
        onClose={() => setSettings(false)} />
    </Modal>}
    {guide && <Modal animationType="slide" onRequestClose={() => setGuide(false)}>
      <RatingGuide onClose={() => setGuide(false)} />
    </Modal>}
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
  compactCard: { maxWidth: 280, paddingBottom: 6 },
  wideCard: { maxWidth: 480 },
  infoIcon: { color: '#96e4cd', textAlign: 'center', fontWeight: '800', borderColor: '#96e4cd', borderWidth: 1, borderRadius: 10, width: 20, height: 20, lineHeight: 18 },
  ratingTitleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingLeft: 4 },
  ratingActions: { flexDirection: 'row', gap: 8 },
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
  browserActions: { position: 'absolute', top: 2, right: 12, flexDirection: 'row', gap: 8, backgroundColor: '#101819', borderRadius: 9 },
  settingsScreen: { flex: 1, backgroundColor: '#101819' },
  settingsScroll: { flexGrow: 1, justifyContent: 'center', padding: 24 },
  settingsSection: { gap: 12, padding: 14, borderWidth: 1, borderColor: '#53635e', borderRadius: 12 },
  sizeOptions: { flexDirection: 'row', gap: 8 },
  ratingSummary: { flexDirection: 'row', flexWrap: 'wrap', gap: 24, paddingBottom: 4 },
  statValue: { color: '#96e4cd', fontSize: 26, fontWeight: '800', fontVariant: ['tabular-nums'] },
  statLabel: { color: '#c4d4cf', fontSize: 13 },
  distributionRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  distributionScore: { color: '#f2f7f5', fontSize: 14, fontWeight: '700', minWidth: 12 },
  distributionLabel: { color: '#c4d4cf', fontSize: 13, flex: 3 },
  distributionTrack: { minHeight: 6, flex: 2, borderRadius: 3, overflow: 'hidden', backgroundColor: '#263533' },
  distributionFill: { minHeight: 6, backgroundColor: '#96e4cd' },
  distributionCount: { color: '#f2f7f5', fontSize: 13, fontVariant: ['tabular-nums'], minWidth: 20, textAlign: 'right' },
});
