# Reel Ratings

A research companion that opens Instagram's official mobile website in a single WebView. On the Reels feed, opted-in reviewers can rate a visible Reel from **1 · Absolute brainrot** to **5 · Good content**. Ratings describe the overall clip. Reviewers can scroll past anything they prefer to leave unrated.

## Pilot behavior

- Instagram owns sign-in, playback, and navigation. This app adds a rating control and allows browsing without participation.
- The Settings popup controls Instagram's WebView size. Its analytics count unique detected Reels while participating and use the latest local rating per Reel. The stats begin with the settings update and stay on the device.
- TestFlight participants can join with one tap. Other builds use an invite code. A rating sends the Reel shortcode, score, random installation ID, capture diagnostics, and available sampled frames and audio to the configured collector. The app prefetches evidence for nearby mounted Reels locally. Unrated evidence is kept in memory.
- The collection service uses MobileCLIP-S2 and LAION CLAP. It retains normalized embeddings, model identifiers, the rating, and timing and coverage diagnostics. Raw media is discarded after inference. An unsent rating can be queued locally until delivered.
- The target visual points match the previous sampler at 12%, 34%, 58%, and 82% of duration. Evidence records the actual timestamps and distinguishes detached seeks from playback fallback. Audio is up to ten seconds from the beginning of a readable source. A supported WebView can also sample up to four seconds of current playback. The media may be unavailable to the WebView where Instagram uses opaque or protected sources. Missing coverage stays explicit in the dataset.

## Run the mobile app

From this directory run `npm ci` then `npm start`. Use an iOS or Android development build for sign-in and live media testing. Set `EXPO_PUBLIC_COLLECTION_ORIGIN` to the collector’s HTTPS origin in the gitignored `.env.local` file for local builds.

The app uses bundle ID `com.micahlai.reelratings`. Native projects can be generated using `npx expo prebuild`. From a linked Expo project, run `eas build --platform all --profile pilot` for iOS internal distribution and an Android APK. iOS ad hoc installs require registered devices and Apple signing credentials.

## Run the collection service

From this directory, run:

```sh
python3 -m venv .venv
.venv/bin/pip install -r server/requirements.txt
COLLECTION_INVITE_CODES=replace-with-generated-codes COLLECTION_DB=data/ratings.sqlite3 \
  .venv/bin/python -m server.app
```

The service listens on port 8080 by default. Provision a persistent volume for the SQLite database and terminate HTTPS for the production host. The included Dockerfile can build the service. Set the invitation codes as deployment secrets. Use long random codes and separate codes with commas. The first start downloads both published checkpoints. It is ready when `GET /health` returns 200.

For a Docker host with a TLS reverse proxy running directly on the host:

```sh
docker build -t reel-ratings-api .
docker volume create reel-ratings-data
docker run -d --name reel-ratings-api --restart unless-stopped \
  --env-file /path/to/collector.env -v reel-ratings-data:/app/data \
  -p 127.0.0.1:8080:8080 reel-ratings-api
```

Point the hostname's DNS record at that host and route HTTPS requests for it to `127.0.0.1:8080`. Allow a 1 MB request body and a 35-second web request window. Verify `/health` on the collector’s configured HTTPS origin before handing out builds. Restrict access to the persistent volume and back it up because it contains the pilot dataset.

Validated submissions go to `POST /v1/ratings`. Export the dataset to JSON Lines with `.venv/bin/python -m server.export data/ratings.sqlite3 > ratings.jsonl`. See [the collection contract](./DATA.md) for interpretation.

## Windows homelab

The Windows launcher runs Waitress on `127.0.0.1:8090`. Keep `server/`, `start-windows.ps1`, the Python `.venv`, and the `data/`, `cache/`, `secrets/`, and `logs/` folders together. Before starting, create `cache/tmp/` and `secrets/invite-code.txt`. Restrict the invite file to operators.

The launcher uses CPU PyTorch in `.venv` by default. For GPU inference, install matching CUDA builds of PyTorch and torchvision and `server/requirements.txt` in `.venv-gpu`. Verify `torch.cuda.is_available()` there, set `compute-device.txt` to `cuda`, and restart the collector. `GET /health` reports the active device. Set the file to `cpu` and restart to return to the original environment.

For server backfill, install `yt-dlp` and `imageio-ffmpeg` in the active environment, create an empty `enable-public-backfill` file beside the launcher, and restart. Two background workers claim rated Reel shortcodes from a SQLite queue. Claims expire so interrupted jobs can resume. Failed retrievals receive one delayed retry. Backfill preserves phone evidence and runs outside the upload request.

MobileCLIP and CLAP each have a dedicated inference worker. On CUDA they use separate streams on the same GPU. Up to two submissions at a time can enter the shared inference stage.

With `HF_HOME` set to the deployment's `cache/huggingface`, load the models once by running `python -c "from server.encoders import Encoders; Encoders()"` from the deployment directory. The launcher uses the cached models and writes the database to `data/ratings.sqlite3`. Operate the homelab's on-demand task with `Start-ScheduledTask -TaskName ReelRatingsCollector` or `Stop-ScheduledTask -TaskName ReelRatingsCollector`.

For a private mobile build, set `EXPO_PUBLIC_COLLECTION_ORIGIN` to the node's Tailscale Serve HTTPS origin. TestFlight users outside the tailnet need a public HTTPS origin. If using a custom hostname, configure the public ingress and its certificate before pointing DNS at the provider's target.

## TestFlight enrollment

The `testflight` EAS profile builds for App Store Connect and reads `EXPO_PUBLIC_COLLECTION_ORIGIN` from the project’s production environment in EAS. Expo embeds this value in the installed app. Testers tap **Join the pilot**, then sign in to Instagram. The app uses production Apple App Attest to enroll and saves the installation's upload token in the iOS Keychain. Internal development and Android builds keep the invite-code flow.

Set `COLLECTION_APPLE_TEAM_ID` to the Team ID used to sign the iOS app. The Windows launcher reads it from `secrets/apple-team-id.txt`. The collector must be reachable over public HTTPS during enrollment. After enrollment, temporary server outages are handled by the app's upload queue.

From this directory, link the Expo project with `npx eas-cli init` after signing in with `npx eas-cli login`. Run `npx eas-cli build --platform ios --profile testflight --auto-submit` to sign and upload the build to App Store Connect. Complete the first-run Apple signing and submission prompts for the team configured on the collector. Before issuing external invitations, verify one fresh TestFlight install on a physical iPhone over cellular with Tailscale off. Check that joining needs no code and that a rating arrives in the collector.

## Pilot checks

Run `npm test` and `python3 -m unittest discover -s server/tests`. Before distributing, verify official sign-in, rating changes, offline delivery, and available frame/audio capture on real iOS and Android devices. Review evidence coverage by platform before using the dataset to train or evaluate a filter.
