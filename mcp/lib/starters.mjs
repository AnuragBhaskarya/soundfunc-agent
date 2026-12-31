// One two-bar phrase makes the differences between voices easy to hear.
// The accents are absolute score positions and can differ on the repeat.
const motif = ['E4', 'REST', 'B4', 'G4', 'REST', 'F#4', 'E4', 'REST',
               'E4', 'REST', 'B4', 'C5', 'REST', 'G4', 'F#4', 'REST'];
const accents = {
  scoop: [2,10], octave: [3,11], siren: [11], fall: [6,14],
};
const names = {
  scoop: 'Low pickup', glass: 'Glass keys', octave: 'Pixel jump', siren: 'Warning call',
  fall: 'Tape fall', rubber: 'Rubber rebound', growl: 'Motor bass',
  rim: 'Wood rim', clap: 'Split clap', tick: 'Needle hats',
};
const kit = Object.keys(names);

export function starter(library, choice, id) {
  const parts = [{ id: 'clean', label: 'Dry motif', style: 'dreamcore', pluck: .8, duty: .76 }];
  for (const key of choice === 'sampler' ? kit : [choice]) {
    const part = { id: key, label: names[key] ?? key, style: 'dreamcore', leadFrom: 'clean' };
    const find = items => items.find(item => item.id === key);
    const lead = find(library.leads);
    const bass = find(library.bass);
    const drum = find(library.percussion);
    const space = find(library.spaces);
    if (lead) {
      Object.assign(part, structuredClone(lead.patch));
      if (accents[key]) part.lead.on = accents[key];
    } else if (bass) {
      Object.assign(part, bass.patch);
    } else if (drum) {
      Object.assign(part, { style: 'rage_heavy_808', bass: {
        voice: 'bounce', note: 'E2', cycle: 8, hits: [0, 3, 6], sustain: .7,
      } }, drum.patch);
    } else if (space) {
      part.space = space.space;
    } else {
      throw new Error(`Unknown sound ${key}. Run sounds for the IDs, or sounds sampler for the new set`);
    }
    parts.push(part);
  }
  return {
    id, title: choice === 'sampler' ? 'After Hours' : (names[choice] ?? choice) + ' study',
    artist: 'soundfunc', source: 'Original', bpm: 148, bars: 2, subdiv: '8th',
    melody: [...motif], parts,
  };
}
