// Piano roll events are [start, length, MIDI, optional bend, bend length, delay].
// Time is in sixteenths. Lanes are allocated by interval, not by chord rank.
import { z } from 'zod';
import { Engine, build } from '../../engine.js';
import { programText, rawScore } from '../../program.js';
import { parseNoteToken } from './composer.mjs';

export const toneSchema = z.object({
  partials: z.array(z.tuple([z.number().min(.125).max(32),z.number().positive().max(2)])).min(1).max(32),
  drums: z.object({snares:z.number().int().min(2).max(8).optional(),hats:z.number().int().min(2).max(8).optional()}).strict().optional(),
  brightness: z.number().min(0).max(6).optional(),
  breath: z.number().min(0).max(.5).optional(),
  attack: z.number().min(.0005).max(.1),
  decay: z.number().min(0).max(30),
  drift: z.number().min(0).max(35),
  drive: z.number().min(.1).max(6),
}).strict();
export const rollSchema = z.object({
  length: z.number().int().min(1).max(64),
  notes: z.array(z.array(z.number().finite()).min(3).max(6)).min(1).max(128),
  tone: toneSchema,
}).strict();

function lanesOf(roll) {
  const lanes = [];
  for (const note of roll.notes.slice().sort((a,b)=>a[0]-b[0] || b[2]-a[2])) {
    const [start,len,midi,bend=0,span=len,delay=0] = note;
    if (start<0 || len<.04 || start+len>roll.length+.00001 || span<=0 || delay<0 ||
        delay+span>len+.00001 || [midi,midi+bend].some(m=>m<32 || m>113))
      throw new Error('Invalid note or slide ' + JSON.stringify(note));
    let lane = lanes.find(l=>l.at(-1)[0]+l.at(-1)[1]<=start+.00001);
    if (!lane) lanes.push(lane=[]);
    lane.push(note);
  }
  if (lanes.length>8) throw new Error('At most eight overlapping notes with a reserved bass lane');
  return lanes;
}

const rounded = n => Number(n.toFixed(5));
function laneFormula(lane, duty) {
  const arms = [];
  let end = 0;
  for (const [start,len,midi,bend=0,span=len,delay=0] of lane) {
    if (end<start) arms.push('r < '+start,'0/0');
    end = rounded(start + len*duty);
    let pitch = String(midi);
    if (bend) {
      const from = rounded(start+delay);
      const fraction = `piecewise(r < ${from}, 0, r < ${rounded(from+span)}, (r − ${from})/${span}, 1)`;
      pitch += ` + (${bend}) · ${fraction}`;
    }
    arms.push('r < '+end,pitch);
  }
  return 'piecewise(' + arms.join(', ') + ', 0/0)';
}

function bassLayer(bass, bars, tuning) {
  const {note,cycle,hits,sustain=.86,voice='bounce'} = bass;
  if (voice!=='bounce' || !note || bass.roots || !cycle || (bars*8)%cycle || !hits?.length || hits[0]!==0 ||
      hits.some((h,i)=>!Number.isInteger(h*2) || h>=cycle || (i && h<=hits[i-1])) ||
      !(sustain>0 && sustain<1)) throw new Error('Use one bounce root, cycle dividing the pass and ordered hits starting at 0');
  const root = parseNoteToken(note);
  if (root.kind!=='note' || root.semi < -19 || root.semi > -5) throw new Error('Choose a bass root from A#1 to C3');
  if(bass.end != null && !(bass.end>hits.at(-1) && bass.end<=cycle)) throw new Error('Bass end must follow the last hit within the cycle');
  const low = rounded(root.semi - .41 + tuning/100);
  const at = hits.map((h,i) => `b < ${hits[i+1]??cycle}, b − ${h}`);
  const gate = hits.map((h,i) => `b < ${hits[i+1]??cycle}, ${rounded(Math.min((bass.end??cycle)-h,((hits[i+1]??cycle)-h)*sustain))}`);
  return [
    ['y2',`piecewise(t < g, ${low} + ${rounded(8-low)} · exp(−8 · t), 0/0)/7.79`],
    ['b',`mod(${bars/2} · (x + 8), ${cycle})`],
    ['t',`piecewise(${at.join(', ')}, 0)`],['g',`piecewise(${gate.join(', ')}, 0)`],
  ];
}

export async function composeRoll({roll,bpm,bars,subdiv,style,duty=.94,tuningCents=0,bass,space,...other}) {
  roll = rollSchema.parse(roll);
  if (subdiv!=='16th' || ![1,2,3,4].includes(bars) || bars*16%roll.length || !(duty>=.2 && duty<=1) ||
      !(bpm>=30 && bpm<=260) || Math.abs(tuningCents)>100 ||
      style!==(bass?'rage_heavy_808':'dreamcore') ||
      ['melody','lead','glide','pluck','support','hats','snares','reply','percussion','rhythm'].some(k=>other[k]!=null))
    throw new Error('Use a repeating 16th roll alone or with a bounce bass, duty .2 to 1');
  const lanes = lanesOf(roll);
  const unit = 15*bars/bpm;
  const formulas = lanes.map(lane=>`(${laneFormula(lane,duty)} − ${rounded(53.41-tuningCents/100)})/7.79`);
  const display = formulas[0];
  const defs = [
    ...(bass ? bassLayer(bass,bars,tuningCents) : [['y2','0/0']]),
    ...formulas.slice(1).map((f,i)=>['y'+(i+3),f]),
    ['r',`mod(${bars} · (x + 8), ${roll.length})`],
  ];
  const scoreText = rawScore(display, defs);
  const code = programText(scoreText.display, scoreText.defs);
  const engine = new Engine();
  const built = await build(engine,null,code,{unit});
  const probes = 128*bars*16;
  try {
    const xs = Float64Array.from({length:probes},(_,i)=>(i+.413)/(128*bars)-8);
    const ys = engine.evalLayers(built.h,xs);
    for (const [j,lane] of lanes.entries()) {
      for (let i=0;i<probes;i++) {
        const t = ((i+.413)/128)%roll.length;
        const hit = lane.find(([s,l])=>t>=s && t<s+l*duty);
        const y = ys[j?j+1:0][i];
        if (!hit && Number.isNaN(y)) continue;
        if (!hit) throw new Error('Unexpected sound at '+t);
        const [s,l,m,b=0,w=l,d=0] = hit;
        const want = m + b*Math.max(0,Math.min(1,(t-s-d)/w));
        if (!(Math.abs(y*7.79 + 53.41-tuningCents/100 - want)<.001)) throw new Error('Roll mismatch at '+t);
      }
    }
  } finally { engine.release(built.h); }
  return {code,...scoreText,unit,bars,bpm,tone:roll.tone,wave:'raw',space,durationSec:16*unit,warnings:[],
    meta:{verification:{probes:probes*lanes.length,voices:lanes.length,events:roll.notes.length},
      ...(bass && {bassPlan:bass,bassVoice:'bounce'})}};
}
