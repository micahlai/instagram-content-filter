# Reels Filter Lab

A Firefox extension and local MobileCLIP classifier for testing whether Instagram's web Reels feed exposes enough evidence to filter clips before playback. The default categories are art and design, filmmaking, and Christian faith or apologetics. The filter skips low-value and unwanted material when the model recognizes it, and vetoes explicit AI-generation disclosures in captions.

## Run the fixture first

1. Run `python3 classifier/server.py --demo` from the project root with Python 3.11 or newer.
2. In Firefox, open `about:debugging#/runtime/this-firefox`, select **Load Temporary Add-on**, and select `extension/manifest.json`. A temporary install lasts until Firefox restarts. [Mozilla instructions](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)
3. Open [the preloaded fixture](http://127.0.0.1:8765/fixture/) and click **Filter Reels**. The first shown clip should be Reel 2. Wait for **3/3 ready ahead**, then advance with the wheel, Down Arrow, or **Next Reel**. The next two approved cards should be fixture Reels 4 and 5. The lab's Reel number reflects discovery order, so use the fixture's caption to identify the card.
4. Repeat at [the lazy fixture](http://127.0.0.1:8765/fixture/?lazy=1). The same cards should appear, with a longer covered transition when additional cards have to mount. Click **Export metrics** while the session is running to compare the transitions. The fixture uses a generated clip and deterministic labels to exercise frame capture, navigation, and the queue.

## Run on Instagram

Stop the demo server before switching modes. Use Python 3.11 or 3.12 if your current Python version lacks PyTorch wheels.

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r classifier/requirements.txt
python classifier/server.py
```

The first run may download MobileCLIP-S2 weights. Once loaded, inference runs on your machine without an inference API, API key, or per-Reel fees. The CPU default uses one PyTorch thread, which was faster in the local benchmark. Use `REELS_FILTER_CPU_THREADS` to compare other thread counts. To try Apple Silicon GPU inference, start the server with `REELS_FILTER_DEVICE=mps python classifier/server.py` and compare latency on the same machine.

The extension can score multiple mounted previews concurrently and leaves capacity for the Reel in view. The server groups up to four incoming requests within a 20 ms window. The metrics report `batchSize`, `serverQueueMs`, and `serverModelMs` separately from the extension's full `classifierMs` round trip. `serverModelMs` includes preparation and inference for the entire batch, so avoid summing it across Reels from the same batch. Four-frame retries for non-reloadable videos still play the mounted Reel under the cover one at a time.

Sign in normally in Firefox and open [Instagram Reels](https://www.instagram.com/reels/). Start with **Measure feed** and scroll through the normal feed. The extension counts readable frames, captions, evidence timing and errors. Export the measurements before clicking **Stop** or navigating away. Then use **Filter Reels** for a separate run. It withholds a Reel while checking and advances past `skip` or `uncertain` results. If it reaches the scan limit, use **Next Reel** to continue. **Stop** restores the regular feed.

In **Measure feed**, the right-side panel shows the current Reel's model decision, frame and caption coverage, capture and classifier timings, server queue and batch timings, and the number of Reels available ahead. Let the Reel play briefly so measurement can sample additional frames naturally.

Use **Keep this** or **Skip this** to label the Reel number shown in the panel. The selected button highlights and the panel confirms which Reel you labeled. Clicking the other button replaces that Reel's label. The export records `userVerdict` beside the classifier's `verdict`. Export before ending the session to keep your labels.

When the combined score narrowly favors a wanted topic, an independently strong caption can resolve the tie if video frames are present and the visual verdict is uncertain. The export marks this as `caption_supported_topic`.

## Verification and limits

```sh
node --test tests/extension.test.cjs
python3 -m unittest discover -s tests
```

The offline checks cover preloaded and lazy navigation, classifier outage, non-blocking measurement, the classifier's request contract, fixture range requests, and poster-only gating. The hosted workspace denied loopback binding. The full Firefox fixture, live Instagram extraction, and MobileCLIP inference still need a run outside that sandbox.

Caption extraction uses the current rendered card, and Instagram's markup and media availability can vary. Clips without readable frames stay uncertain unless explicitly labeled AI-generated. Audio, OCR, creator preferences, and dedicated AI-video provenance checks are future work. MobileCLIP category scores are uncalibrated and the prototype can misclassify content. Labels and captions can reveal declared synthetic media, but available evidence cannot guarantee a clip is human-made.

If Instagram supplies only a preview frame, **Filter Reels** makes another capture attempt when a skipped or uncertain Reel reaches the covered viewport. It briefly plays the mounted video muted to collect more frames. An earlier uncertain Reel with a strong caption signal gets this check before the extension jumps to a later approved Reel. In the next export, compare `firstMeasurement.frameCount` with the final `frameCount`, and `decisionReason` with the first decision. `sampledNativeMotion` records that the extension attempted muted capture. A `non-reloadable-source` entry can remain after successful native capture. In version 2 exports, the margin compares the highest-scoring topic with the strongest topic on the other side of the keep/skip decision. Scores and margins are diagnostic values.

See [the project plan](docs/project-plan.md) for the decision gates and iOS and Android path.

## Mobile app

The Expo app in `mobile/` opens Instagram directly and includes a local Reels demo with story and message entry points, a controlled Reels feed, and its own settings. See the [mobile implementation and release plan](docs/project-plan.md#native-mobile-implementation-and-release) for iOS simulator checks and the App Store and Google Play milestones.

To use MobileCLIP in the iOS simulator, start `python classifier/server.py` from the repo root with the classifier environment active. In another terminal, run `EXPO_PUBLIC_REELS_DEMO=1 EXPO_PUBLIC_REELS_CLASSIFIER=local npx expo start --go --ios` from `mobile/`. The simulator sends bundled sample frames and captions to the loopback server. Fixture mode matches the configured phrases against its captions when the local classifier switch is omitted. The local classifier switch is for development builds.

In **Reels settings**, enter comma-separated words or descriptions under **Include topics** and **Block topics**. Any matching block topic takes priority. With include topics configured, a Reel must match at least one. Live ML can use sampled frames or caption text. Choose optional categories under **Common things to block** to add specific visual and caption descriptions alongside your custom rules. Empty lists and no checked categories bypass the classifier. Older classifier processes should be restarted after this update.

### Live Instagram on iOS

Run `npx expo start --go --ios` from `mobile/`. The app opens Instagram’s official mobile website directly as its main screen. Use Instagram’s own sign-in page. External top-level navigation and new windows are blocked in this build, so an account flow that needs either may stop.

Open **Reels settings** above Instagram to configure the Reel limit, cooldown, and ML filter independently. Each feed Reel restarts the limit reset timer. Your full allowance returns after the configured break from the feed. Opening the Reels feed applies the controls automatically. A Reel opened at an individual share link plays normally, and an upward swipe switches to the controlled feed. Native feature handling depends on Instagram’s current mobile web routes and player.

Start `python classifier/server.py` on the Mac to use the ML filter in the simulator. The WebView sends only sampled Reel frames and caption text to the app, which forwards them to the loopback classifier. With ML filtering disabled, the cap and cooldown work without the server. To exercise the controls against the local fixture, start Expo with `EXPO_PUBLIC_REELS_DEMO=1 npx expo start --go --ios`.
