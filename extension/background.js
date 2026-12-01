const endpoint = "http://127.0.0.1:8765";

browser.runtime.onMessage.addListener((message, sender) => {
  if (!sender.url || !sender.tab) return;
  const { origin, pathname } = new URL(sender.url);
  const trusted = origin === "https://www.instagram.com" ||
    (origin === endpoint && pathname.startsWith("/fixture/"));
  if (!trusted || !["health", "classify"].includes(message?.type)) return;

  return (async () => {
    try {
      const response = await fetch(`${endpoint}/${message.type}`, {
        ...(message.type === "classify" && {
          method: "POST",
          // The server requires this header and declines cross-origin preflights.
          headers: { "Content-Type": "application/json", "X-Reels-Filter": "1" },
          body: JSON.stringify(message.evidence),
        }),
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw new Error(`Classifier returned HTTP ${response.status}.`);
      return await response.json();
    } catch {
      return { error: "Local classifier unavailable. Check the server and try again." };
    }
  })();
});
