const feed = document.querySelector("main");
const topics = ["low_value", "art", "low_value", "filmmaking", "faith", "low_value", "art", "low_value", "faith"];
const lazy = new URLSearchParams(location.search).has("lazy");
let mounted = 0;

function mount() {
  if (mounted >= topics.length) return;
  const index = mounted++;
  const card = document.createElement("article");
  card.dataset.reelCard = `fixture-${index}`;
  const video = document.createElement("video");
  video.src = "sample.mp4";
  video.preload = "auto";
  video.playsInline = video.muted = video.loop = true;
  const caption = document.createElement("p");
  caption.dataset.reelCaption = "";
  caption.textContent = `Reel ${index + 1} · fixture ${topics[index]}`;
  card.append(video, caption);
  feed.append(card);
}

if (lazy) {
  mount();
  mount();
  feed.addEventListener("scroll", () => {
    if (feed.scrollHeight - feed.scrollTop < feed.clientHeight * 1.2) mount();
  });
} else {
  topics.forEach(mount);
}
