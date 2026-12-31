// Require visible text even when the browser input constraints are bypassed.
export function validUsername(value) {
  return (
    typeof value === 'string' &&
    value.length <= 28 &&
    /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(value) &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(value)
  );
}

export async function fingerprint(cur, bars, { pal, shake, invertOnDrop, layerOpts, wave, tone, reel }) {
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      cur.src,
      cur.unit,
      cur.bars,
      bars,
      cur.space,
      wave,
      tone,
      pal.bg,
      shake,
      invertOnDrop,
      layerOpts.hook,
      layerOpts.brandMark,
      layerOpts.part,
      false, // Keep the fingerprint compatible with existing curve-off retries.
      ...(layerOpts.formulaStyle !== 'beautified' ? ['raw'] : []),
      ...(reel ? [{ reel: reel.spec }] : []),
    ]),
  );
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}
