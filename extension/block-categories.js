const BLOCK_CATEGORIES = [
  {
    id: 'brainrot', label: 'Brainrot',
    descriptions: ['split-screen mobile gameplay under an unrelated video', 'rapid cuts with repeated animated effects and nonsense captions',
      'looped gameplay beside unrelated talking-head footage'],
  },
  {
    id: 'memes', label: 'Memes and reaction edits',
    descriptions: ['recognizable meme template with a punchline in large text', 'reaction face edit responding to another clip',
      'viral meme montage with exaggerated reaction images'],
  },
  {
    id: 'suggestive', label: 'Sexually suggestive content',
    descriptions: ['sexually suggestive dancing or posing with emphasis on body parts', 'sexualized close-up framing or provocative gestures',
      'a caption promoting adult sexual content'],
  },
  {
    id: 'rage', label: 'Rage bait and pile-ons',
    descriptions: ['provocative street interview edited to provoke anger', 'outrage reaction rant mocking an individual',
      'caption baiting a hostile argument or inviting viewers to ridicule someone'],
  },
  {
    id: 'shock', label: 'Graphic or shocking footage',
    descriptions: ['visible blood or serious injury after an accident', 'graphic fight or violent assault footage',
      'jump scare with a frightening face suddenly filling the screen'],
  },
  {
    id: 'engagement', label: 'Engagement bait',
    descriptions: ['caption asking viewers to comment a keyword or tag friends for a reward', 'artificial suspense telling viewers to wait until the end',
      'looping clip that repeatedly delays revealing the promised result'],
  },
  {
    id: 'ads', label: 'Ads and sales pitches',
    descriptions: ['influencer product promotion with discount code or affiliate link', 'shopping video urging viewers to buy a product',
      'sponsored product demonstration with a sales call to action'],
  },
  {
    id: 'scams', label: 'Get-rich-quick pitches',
    descriptions: ['promises of easy money or guaranteed investment returns', 'crypto or day trading pitch showing profits and asking people to message',
      'passive income pitch promising quick wealth with little work'],
  },
];

if (typeof module !== "undefined") module.exports = { BLOCK_CATEGORIES };
