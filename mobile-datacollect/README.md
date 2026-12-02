# Reel Ratings

A research companion that opens Instagram's official mobile website in a single WebView. On the Reels feed, opted-in reviewers can rate a visible Reel from **1 · Absolute brainrot** to **5 · Good content**. Ratings describe the overall clip. Reviewers can scroll past anything they prefer to leave unrated.

## Pilot behavior

- Instagram owns sign-in, playback, and navigation. This app adds a rating control and allows browsing without participation.
- Use an invite code to participate. A rating sends the Reel shortcode, score, random installation ID, capture diagnostics, and available sampled frames and audio to `https://reel-ml-filter.micahlai.com`. The app prefetches evidence for nearby mounted Reels locally. Unrated evidence is kept in memory.
- The collection service uses MobileCLIP-S2 and LAION CLAP. It retains normalized embeddings, model identifiers, the rating, and timing and coverage diagnostics. Raw media is discarded after inference. An unsent rating can be queued locally until delivered.
- The target visual points match the previous sampler at 12%, 34%, 58%, and 82% of duration. Evidence records the actual timestamps and distinguishes detached seeks from playback fallback. Audio is up to ten seconds from the beginning of a readable source. A supported WebView can also sample up to four seconds of current playback. The media may be unavailable to the WebView where Instagram uses opaque or protected sources. Missing coverage stays explicit in the dataset.

## Run the mobile app

From this directory run `npm ci` then `npm start`. Use an iOS or Android development build for sign-in and live media testing. The production endpoint is built in. Setting `EXPO_PUBLIC_COLLECTION_ORIGIN` to an HTTPS staging origin permits local integration against a trusted dev endpoint.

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

Point the hostname's DNS record at that host and route HTTPS requests for it to `127.0.0.1:8080`. Allow a 1 MB request body and a 35-second web request window. Verify `https://reel-ml-filter.micahlai.com/health` before handing out builds. Restrict access to the persistent volume and back it up because it contains the pilot dataset.

Validated submissions go to `POST /v1/ratings`. Export the dataset to JSON Lines with `.venv/bin/python -m server.export data/ratings.sqlite3 > ratings.jsonl`. See [the collection contract](./DATA.md) for interpretation.

## Pilot checks

Run `npm test` and `python3 -m unittest discover -s server/tests`. Before distributing, verify official sign-in, rating changes, offline delivery, and available frame/audio capture on real iOS and Android devices. Review evidence coverage by platform before using the dataset to train or evaluate a filter.
