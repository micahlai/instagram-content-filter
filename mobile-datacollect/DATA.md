# Collection contract

The mobile app is a rating companion for the official Instagram website. Client participation is opt-in and uses a pilot invitation code. Only rated Reels reach the API. Near the visible Reel, the WebView prepares evidence with one low-priority capture at a time. Rating and scrolling work independently of capture and inference.

The dataset records the public-facing Reel shortcode, an anonymous installation identifier, an ordinal score, client and server timestamps, platform, actual and requested frame timestamps, capture quality, playback mute state at rating, audio availability, source, start and duration, model/checkpoint IDs, and L2-normalized embeddings for each captured frame and the audio segment. Playback mute state measures the player setting. It cannot establish that the reviewer heard the audio. There is no account, caption, microphone, cookie, or feed history field.

The same installation can revise a Reel rating. A monotonic client revision prevents a delayed retry from putting back an earlier rating, and submission IDs make retries idempotent. Retrying an upload may duplicate inference work after an interruption. It preserves a single final row per installation and Reel.

Raw JPEG and WAV evidence is accepted only in bounded authenticated requests, used for inference, and omitted from the database and export. The app may retain pending raw evidence locally while retrying. Pausing collection clears local pending work. Submitted rows stay in the dataset. Audio is opportunistic and may be unavailable when the WebView cannot read the video source. The server stores the reason when available. Treat missing audio and approximate visual timestamps as coverage information.

Keep a held-out evaluation split grouped by Reel shortcode so that duplicate ratings cannot reach both training and evaluation. Preserve disagreement between reviewers and inspect evidence availability before comparing devices or model variants.
