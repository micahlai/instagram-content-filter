import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, BackHandler, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { backgroundReelsScript, liveToggles, startLiveScript } from './live-script';

const origin = 'https://www.instagram.com';
const source = { uri: origin };
const reelsSource = { uri: origin + '/reels/' };
const reelPath = /^\/reels?\/([\w-]+)\/?$/;
const backgroundScripts = Array.from({ length: 5 }, (_, lane) => backgroundReelsScript(lane));
const instagramHosts = new Set(['instagram.com', 'www.instagram.com']);

function allowNavigation({ url, isTopFrame }) {
  try {
    const destination = new URL(url);
    return destination.protocol === 'https:'
      && (isTopFrame === false || instagramHosts.has(destination.hostname));
  } catch {
    return false;
  }
}

export default function InstagramBrowser({ settings, openSettings, closeSettings, settingsPanel, handleReels }) {
  const browser = useRef(null);
  const canGoBack = useRef(false);
  const currentUrl = useRef(null);
  const [navHeight, setNavHeight] = useState(60);
  const [inFeed, setInFeed] = useState(false);
  const background = useRef([]);
  const pool = useMemo(() => ({
    reserved: new Set(), approved: [], completed: new Set(), rejected: 0, blocked: 0, noInclude: 0, errors: 0, noEvidence: 0, withFrames: 0,
  }), [settings]);
  const pooling = inFeed && liveToggles(settings).filterEnabled;
  const settingsKey = useMemo(() => JSON.stringify(settings), [settings]);
  const script = useMemo(() => startLiveScript(settings), [settings]);

  useEffect(() => {
    browser.current?.injectJavaScript(
      `window.reelsCompanion?.update(${JSON.stringify(liveToggles(settings))}); true;`
    );
  }, [settings]);

  async function onMessage({ nativeEvent }) {
    if (!nativeEvent.url || !nativeEvent.url.startsWith(origin + '/') || nativeEvent.data.length > 750_000) return;
    let message;
    try {
      message = JSON.parse(nativeEvent.data);
    } catch {
      return;
    }
    if (message?.type === 'navigation-height' && Number.isFinite(message.height)) {
      setNavHeight(Math.max(35, Math.min(120, message.height)));
      return;
    }
    if (message?.type === 'navigation-tap') {
      closeSettings();
      return;
    }
    if (message?.type === 'feed-state') {
      setInFeed(message.active === true);
      return;
    }
    if (typeof message?.id !== 'string' || !/^[a-z0-9]+:\d+$/.test(message.id)
        || !['check', 'record', 'classify', 'background-next'].includes(message.type)) return;
    let result;
    try {
      if (message.type === 'background-next') {
        const known = new Set(Array.isArray(message.seen) ? message.seen.slice(-500) : []);
        const next = () => {
          while (pool.approved.length && known.has(pool.approved[0])) pool.approved.shift();
          return pool.approved.shift();
        };
        let path = next();
        const deadline = Date.now() + (message.wait ? 4500 : 0);
        while (!path && pooling && pool.completed.size < settings.backgroundWindows && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 200));
          path = next();
        }
        result = { path, stats: {
          checked: pool.rejected, blocked: pool.blocked, noInclude: pool.noInclude, errors: pool.errors,
          withFrames: pool.withFrames, noEvidence: pool.noEvidence, finished: pool.completed.size === settings.backgroundWindows,
        } };
      } else result = await handleReels(message);
    } catch {
      result = { error: 'Reels controls could not complete this request. Try again.' };
    }
    browser.current?.injectJavaScript(
      `window.reelsCompanion?.reply(${JSON.stringify(message.id)}, ${JSON.stringify(result)}); true;`
    );
  }

  async function onBackgroundMessage(lane, { nativeEvent }) {
    if (!pooling || !/^https:\/\/www\.instagram\.com\/reels?(?:\/|$)/.test(nativeEvent.url) || nativeEvent.data.length > 750_000) return;
    let message;
    try { message = JSON.parse(nativeEvent.data); } catch { return; }
    if (message?.type === 'scan-complete') {
      pool.completed.add(lane);
      return;
    }
    const match = typeof message?.path === 'string' && reelPath.exec(message.path);
    if (!match || !/^\d+:\d+$/.test(message.id) || !['reserve', 'candidate'].includes(message.type)) return;
    const path = `/reel/${match[1]}/`;
    const reply = result => background.current[lane]?.injectJavaScript(
      `window.reelsBackground?.(${JSON.stringify(message.id)}, ${JSON.stringify(result)}); true;`
    );
    if (message.type === 'reserve') {
      const available = pool.reserved.size < settings.backgroundWindows * 16 && !pool.reserved.has(path);
      if (available) pool.reserved.add(path);
      reply({ ok: available });
      return;
    }
    if (!pool.reserved.has(path)) return;
    try {
      const evidence = message.evidence;
      if (evidence && !evidence.frames?.length && !evidence.poster && !evidence.text?.trim()) {
        pool.noEvidence++;
        pool.reserved.delete(path);
        reply({ ok: false });
        return;
      }
      const result = await handleReels({ type: 'classify', evidence });
      if (result.verdict === 'allow' && !pool.approved.includes(path)) pool.approved.push(path);
      if (result.verdict === 'skip' || result.verdict === 'uncertain') pool.rejected++;
      if (result.reason === 'block_match') pool.blocked++;
      if (result.reason === 'no_include_match') pool.noInclude++;
      if (Array.isArray(message.evidence?.frames) && message.evidence.frames.length) pool.withFrames++;
      if (result.error) { pool.errors++; pool.reserved.delete(path); }
      reply({ ok: !result.error });
    } catch {
      pool.errors++;
      pool.reserved.delete(path);
      reply({ ok: false });
    }
  }

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (settingsPanel) { closeSettings(); return true; }
      if (!canGoBack.current || !browser.current) return false;
      browser.current.goBack();
      return true;
    });
    return () => subscription.remove();
  }, [settingsPanel, closeSettings]);

  return <SafeAreaView style={styles.screen}>
    <View style={styles.toolbar}>
      <Pressable accessibilityRole="button" onPress={openSettings} style={styles.button}>
        <Text style={styles.text}>Reels settings</Text>
      </Pressable>
    </View>
    <View style={styles.browser}>
      {pooling && backgroundScripts.slice(0, settings.backgroundWindows).map((worker, lane) =>
        <View key={`${settingsKey}:${lane}`} pointerEvents="none" importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden style={styles.worker}>
          <WebView ref={view => { background.current[lane] = view; }} source={reelsSource}
            originWhitelist={['*']}
            onShouldStartLoadWithRequest={request => allowNavigation(request) &&
              (request.isTopFrame === false || /^https:\/\/www\.instagram\.com\/reels?(?:\/|$)/.test(request.url))}
            injectedJavaScript={worker} onMessage={event => void onBackgroundMessage(lane, event)}
            mediaPlaybackRequiresUserAction allowsInlineMediaPlayback />
        </View>)}
      <WebView
        ref={browser}
        source={source}
        injectedJavaScriptBeforeContentLoaded={script}
        injectedJavaScript={script}
        onMessage={onMessage}
        originWhitelist={['*']}
        onShouldStartLoadWithRequest={allowNavigation}
        onNavigationStateChange={event => {
          canGoBack.current = event.canGoBack;
          if (currentUrl.current && currentUrl.current !== event.url) closeSettings();
          currentUrl.current = event.url;
        }}
        onOpenWindow={() => {}}
        allowsInlineMediaPlayback
        allowsBackForwardNavigationGestures
        startInLoadingState
        renderLoading={() => <View pointerEvents="none" style={[styles.overlay, { bottom: navHeight }]}><ActivityIndicator accessibilityLabel="Loading Instagram" /></View>}
        renderError={() => <View style={[styles.overlay, { bottom: navHeight }]}>
          <Text style={styles.text}>Instagram could not load.</Text>
          <Pressable accessibilityRole="button" onPress={() => browser.current?.reload()} style={styles.button}>
            <Text style={styles.text}>Reload</Text>
          </Pressable>
        </View>}
        style={styles.browser}
      />
      {settingsPanel && <View style={[styles.settingsPanel, { bottom: navHeight }]}>{settingsPanel}</View>}
    </View>
  </SafeAreaView>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#101318' },
  toolbar: { alignItems: 'center', paddingHorizontal: 10 },
  button: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 10 },
  text: { color: '#EAF0FF', fontWeight: '700' },
  browser: { flex: 1 },
  worker: { ...StyleSheet.absoluteFillObject, opacity: 0.01 },
  settingsPanel: { ...StyleSheet.absoluteFillObject, backgroundColor: '#161A32' },
  overlay: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', backgroundColor: '#101318', gap: 12 },
});
