// Read explicit musical controls from a short brief. No file access, save
// authorization or tool choices can be inferred from prose.
export function parseBrief(text) {
  // Canonicalize prolonged spellings without collapsing digits in BPM or 808.
  const s = text
    .toLowerCase()
    .replace(/([a-z])\1{2,}/g, '$1$1')
    .replace(/[-_]/g, ' ')
    .replace(/\s+/g, ' ');
  if (/\b(?:siren|orbit)\b/.test(s) && !/(?:no|avoid|without) (?:a )?(?:siren|orbit)/.test(s))
    throw Error('Choose a pitched lead with connected bends instead of periodic siren motion.');
  const solo = /\b(?:melody only|solo melody|bare hook|lead only)\b/.test(s);
  const genre = solo
    ? 'melody'
    : /murder/.test(s)
      ? 'murder phonk'
      : /\b(?:hard ?)?tekk?\b/.test(s)
        ? 'dark hardtekk'
        : (/\b(drill|metal|house|drift|hardwave|dreamcore|backroom)\b/.exec(s)?.[1] ?? 'modern phonk');
  if (/\b(?:no|without) (?:an? )?(?:intro|build|drop|break|return)\b/.test(s))
    throw Error('List only the sections to include in playback order.');
  const lead =
    s.match(/\b(raw ?saw|cowbell|bell|pluck|reed|gliss) (?:lead|melody|hook)\b/)?.[1] ??
    s.match(/\b(?:lead|melody) (?:on |with |using )?(raw ?saw|cowbell|bell|pluck|reed|gliss)\b/)?.[1];
  const bass =
    solo || /\b(no|without) (?:any )?bass\b/.test(s)
      ? 'none'
      : /reverse ?bass/.test(s)
        ? 'reverseBass'
        : /raw ?saw (?:sub )?bass|bass (?:on |with )?raw ?saw/.test(s)
          ? 'rawSaw'
          : /\b808\b/.test(s)
            ? '808'
            : /vibrat\w* (?:sub )?bass/.test(s)
              ? 'vibrating'
              : /distort\w* (?:sub )?bass/.test(s)
                ? 'distorted'
                : undefined;
  if (/\b(?:no|without) (?:a )?(?:raw ?saw|cowbell|bell|reed|pluck|gliss) (?:lead|hook|melody)\b/.test(s))
    throw Error('Name the lead to use, or omit it to let Soundfunc choose.');
  if (!lead && /\b(?:violin|piano|flute|guitar|saxophone|organ|brass) (?:lead|melody|hook)\b/.test(s))
    throw Error(
      'Unknown rack lead. Use reed, pluck, gliss, raw saw, bell or cowbell. Custom instruments use sf_ideas.',
    );
  const controls = {};
  if (/\b(?:no|without) kicks?\b/.test(s)) controls.kick = false;
  else if (/vibrat\w* kicks?/.test(s)) controls.kick = { vibrato: 1.05 };
  if (/\b(?:no|without) sub(?: ?bass)?\b/.test(s)) controls.sub = false;
  if (/\b(?:no|without) (?:raw )?saw\b/.test(s)) controls.saw = false;
  if (/distort\w* (?:sub|(?:raw )?saw|bass)/.test(s) && controls.sub !== false)
    controls.sub = { distortion: 0.85 };
  if (/vibrat\w* (?:sub )?bass/.test(s)) controls.bass = { vibrato: 1.3 };
  if (
    /long(?:er)? (?:distort\w* )?(?:bass|sub|saw)(?: tails?)?|(?:bass|sub|saw) (?:with )?(?:a )?long(?:er)? (?:distort\w* )?tail/.test(
      s,
    )
  ) {
    for (const lane of ['sub', 'bass', 'saw'])
      if (controls[lane] !== false) controls[lane] = { ...controls[lane], gate: 0.96 };
  }
  const gap = s.match(/\b(half|one|two|0\.5|1(?:\.5)?|2) beat (?:pause|rest|gap|silence)/)?.[1];
  const bpm = s.match(/\b(\d{2,3})\s*bpm\b/)?.[1];
  const bars = s.match(/\b(\d+) bars?(?: per section)?\b/)?.[1];
  const count = s.match(/\b(\d+|two|three|four|five|six|seven|eight) (?:distinct )?(?:pitches|notes? (?:maximum|max|only))\b/)?.[1]
    ?? s.match(/\b([2-8]|two|three|four|five|six|seven|eight) notes\b(?! (?:per|a|each|in)\b)/)?.[1];
  const maxNotes = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 }[count] ?? count;
  const arrangement = Array.from(s.matchAll(/\b(intro|hook|break|build(?: ?up)?|drop|return)\b/g), (m) =>
    m[1].startsWith('build') ? 'build' : m[1],
  );
  const sections = arrangement.filter(
    (role) =>
      role !== 'hook' ||
      /\bhook\s*(?:then|,|to|and|>)?\s*(?:a )?(?:build|drop|break|return)\b/.test(s) ||
      /(?:intro|build|drop|break|return)\s*(?:then|,|to|and|>)\s*(?:a )?hook\b/.test(s),
  );
  return {
    genre,
    controls,
    ...(/\b(?:taal|steady pulse|steady rhythm)\b/.test(s) && !/syncopat|polyrhythm|rubato|free time|off ?beat/.test(s) && { pulse: 'steady' }),
    ...(gap && { buildGap: { half: 0.5, one: 1, two: 2 }[gap] ?? Number(gap) }),
    ...(/\b(?:harmon(?:y|ies)|countermelody|support voice)\b/.test(s) && {
      harmony: !/(?:no|without) harmon/.test(s),
    }),
    ...(/\b(?:high energy|explosive|powerful|hard hitting)\b/.test(s) && { energy: 0.82 }),
    lead: lead?.includes('saw') ? 'rawSaw' : lead,
    bass,
    ...(bpm && { bpm: Number(bpm) }),
    ...(bars && { bars: Number(bars) }),
    ...(maxNotes && { maxNotes: Number(maxNotes) }),
    ...(sections.length && { arrangement: sections }),
  };
}
