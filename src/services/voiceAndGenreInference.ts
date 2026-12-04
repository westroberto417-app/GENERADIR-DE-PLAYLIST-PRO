import {
  CURVE_PRESETS,
  DEFAULT_AUTO_CURVE_SCHEDULE,
  type AutoCurveSlot,
  type FixedCurvePreset,
  type ProgressiveCurveConfig,
  type TrackRecord,
  type VoiceType,
} from '../types/studio';
import { normalizeText } from './metadataParser';

const GROUP_MARKERS_REGEX =
  /\b(los|las|the|band|banda|orquesta|orchestra|sonora|combo|trio|tr[ií]o|cuarteto|quinteto|sexteto|duet|d[uú]o|duo|hermanos|brothers|sisters|ensemble|coro|choir|proyecto|project|crew|clan|army|system|collective|grupo|conjunto|charanga|mariachi|boys|girls|kids|club|syndicate|machine|academy|republic)\b/i;

const MULTI_ARTIST_SEPARATORS = /(\s+&\s+|\s+y\s+|\s+e\s+|\s+feat\.?\s+|\s+ft\.?\s+|\s+vs\.?\s+|,|\/)/i;

const KNOWN_FEMALE_SOLO = new Set([
  'shakira', 'madonna', 'beyonce', 'rihanna', 'adele', 'taylor', 'karol', 'rosalia',
  'thalia', 'gloria', 'selena', 'laura', 'celine', 'whitney', 'mariah', 'gaga',
  'dua', 'billie', 'ariana', 'katy', 'britney', 'christina', 'jennifer', 'mercedes',
  'julieta', 'natalia', 'paulina', 'yuridia', 'belinda', 'ana', 'maria', 'carmen',
  'lucia', 'sofia', 'valeria', 'isabel', 'isabella', 'rosa', 'patricia', 'marta',
  'andrea', 'paula', 'elena', 'clara', 'alicia', 'silvia', 'nancy', 'amy', 'sade',
  'alanis', 'bjork', 'cher', 'kylie', 'gwen', 'pink', 'norah', 'lorde', 'sia',
  'lana', 'miley', 'olivia', 'sabrina', 'camila', 'becky', 'natti', 'anitta',
  'emilia', 'tini', 'lali', 'nicki', 'cardi', 'doja', 'sza', 'kehlani', 'halsey',
  'avril', 'shania', 'diana', 'aretha', 'tina', 'janet', 'alessia', 'ella', 'nina',
  'monica', 'veronica', 'alejandra', 'adriana', 'beatriz', 'carla', 'claudia',
  'daniela', 'diana', 'esther', 'eva', 'fabiola', 'fernanda', 'gabriela', 'gilda',
  'glenda', 'irene', 'jessica', 'johanna', 'karina', 'katherine', 'laura', 'leticia',
  'liliana', 'lorena', 'luisa', 'marcela', 'margarita', 'mariana', 'marisol',
  'melissa', 'miriam', 'nadia', 'noelia', 'olga', 'paloma', 'pamela', 'raquel',
  'rebeca', 'rocio', 'rosemary', 'roxana', 'sandra', 'sara', 'sheryl', 'sonia',
  'susana', 'tamara', 'teresa', 'vanesa', 'vanessa', 'victoria', 'viviana', 'yolanda',
]);

const KNOWN_MALE_SOLO = new Set([
  'juan', 'carlos', 'luis', 'jose', 'miguel', 'pedro', 'pablo', 'diego', 'alejandro',
  'david', 'daniel', 'jorge', 'fernando', 'ricardo', 'roberto', 'marco', 'marcos',
  'marc', 'ricky', 'enrique', 'julio', 'chayanne', 'maluma', 'ozuna', 'rauw',
  'feid', 'cristian', 'christian', 'manuel', 'sebastian', 'camilo', 'fonseca',
  'juanes', 'vicente', 'elvis', 'michael', 'prince', 'frank', 'bruno', 'ed',
  'justin', 'drake', 'elton', 'freddie', 'john', 'paul', 'george', 'bob', 'bruce',
  'bryan', 'sting', 'phil', 'rod', 'lionel', 'stevie', 'barry', 'marvin', 'sam',
  'harry', 'shawn', 'charlie', 'romeo', 'hector', 'gilberto', 'willie', 'ruben',
  'marcello', 'sergio', 'gustavo', 'andres', 'antonio', 'arturo', 'benjamin',
  'bernardo', 'césar', 'cesar', 'claudio', 'cristobal', 'dario', 'eduardo',
  'emilio', 'ernesto', 'esteban', 'fabian', 'federico', 'felipe', 'francisco',
  'gabriel', 'gerardo', 'gonzalo', 'guillermo', 'hernan', 'hugo', 'ignacio',
  'ivan', 'jaime', 'javier', 'jesus', 'joaquin', 'jonathan', 'jordi', 'julian',
  'kevin', 'leonardo', 'lorenzo', 'lucas', 'mariano', 'mario', 'martin', 'mateo',
  'mauricio', 'maximo', 'nicolas', 'omar', 'orlando', 'oscar', 'patricio', 'rafael',
  'ramon', 'raul', 'renato', 'rodrigo', 'rolando', 'salvador', 'santiago', 'simon',
  'tomas', 'ulises', 'victor', 'walter', 'xavier', 'yandel', 'wisin', 'don',
]);

const KNOWN_GROUP_NAMES = new Set([
  'queen', 'coldplay', 'u2', 'metallica', 'nirvana', 'oasis', 'aerosmith', 'beatles',
  'stones', 'pink floyd', 'led zeppelin', 'ac dc', 'acdc', 'mana', 'soda stereo',
  'enanitos verdes', 'cafe tacvba', 'zoe', 'morat', 'camilo sesto', // note camilo sesto is male, excluded below
].filter((x) => x !== 'camilo sesto'));

const MALE_NAMES_ENDING_IN_A = new Set([
  'luca', 'joshua', 'noah', 'ezra', 'elijah', 'jonah', 'micah', 'borja', 'kike',
  'garcia', 'rivera', 'silva', 'pereira', 'mendoza', 'miranda', 'medina', 'molina',
]);

export function estimateArtistVoice(
  artist: string,
  overridesMap?: Record<string, VoiceType | null>
): { voiceType: VoiceType | null; estimated: boolean } {
  const norm = normalizeText(artist);
  if (!norm || norm === 'desconocido' || norm === 'varios' || norm === 'various artists') {
    return { voiceType: null, estimated: true };
  }

  if (overridesMap && Object.prototype.hasOwnProperty.call(overridesMap, norm)) {
    return { voiceType: overridesMap[norm] ?? null, estimated: false };
  }

  if (KNOWN_GROUP_NAMES.has(norm)) {
    return { voiceType: 'group', estimated: true };
  }

  if (MULTI_ARTIST_SEPARATORS.test(artist) || GROUP_MARKERS_REGEX.test(artist)) {
    return { voiceType: 'group', estimated: true };
  }

  const words = norm.split(' ').filter(Boolean);
  const first = words[0] || '';
  const second = words[1] || '';

  if (first === 'dj' || first === 'mc') {
    return { voiceType: 'male', estimated: true };
  }

  if (KNOWN_FEMALE_SOLO.has(first) || (words.length >= 2 && KNOWN_FEMALE_SOLO.has(`${first} ${second}`))) {
    return { voiceType: 'female', estimated: true };
  }
  if (KNOWN_MALE_SOLO.has(first) || (words.length >= 2 && KNOWN_MALE_SOLO.has(`${first} ${second}`))) {
    return { voiceType: 'male', estimated: true };
  }

  if (words.length >= 2 && words.length <= 3 && first.length >= 3) {
    if (first.endsWith('a') && !MALE_NAMES_ENDING_IN_A.has(first)) {
      return { voiceType: 'female', estimated: true };
    }
    if (/(o|el|os|es|an|er|in|on)$/.test(first)) {
      return { voiceType: 'male', estimated: true };
    }
  }

  return { voiceType: null, estimated: true };
}

export function cycleVoiceType(current: VoiceType | null | undefined): VoiceType | null {
  if (current === 'female') return 'male';
  if (current === 'male') return 'group';
  if (current === 'group') return null;
  return 'female';
}

export function formatVoiceIcon(voice: VoiceType | null | undefined): string {
  if (voice === 'female') return '♀';
  if (voice === 'male') return '♂';
  if (voice === 'group') return '👥';
  return '—';
}

export function formatVoiceLabel(voice: VoiceType | null | undefined, estimated?: boolean): string {
  if (!voice) return 'Sin dato';
  const base =
    voice === 'female' ? '♀ Femenina' : voice === 'male' ? '♂ Masculina' : '👥 Grupo';
  return estimated ? `≈ ${base}` : base;
}

export function getTrackBrightness(track: Pick<TrackRecord, 'brightness' | 'valence'>): number {
  if (typeof track.brightness === 'number' && Number.isFinite(track.brightness)) {
    return track.brightness;
  }
  if (typeof track.valence === 'number' && Number.isFinite(track.valence)) {
    return track.valence;
  }
  return 50;
}

/**
 * Deduce genre by acoustic & metadata similarity (k-NN over BPM, energy, brightness, danceability, year)
 * when a track lacks a known genre tag.
 */
export function deduceGenreBySimilarity(
  target: TrackRecord,
  catalogTracks: TrackRecord[]
): { genre: string; confidence: number } | null {
  const labeled = catalogTracks.filter(
    (t) =>
      t.id !== target.id &&
      !t.isSpotFolder &&
      t.genre &&
      t.genre !== 'Desconocido' &&
      !t.genreEstimated
  );
  if (labeled.length === 0) return null;

  const targetEnergy = target.energyScore ?? 50;
  const targetBrightness = getTrackBrightness(target);

  const scored: Array<{ genre: string; sim: number }> = [];
  for (const ref of labeled) {
    let weightedSim = 0;
    let totalWeight = 0;

    if (target.bpm !== null && ref.bpm !== null) {
      const bpmDist = Math.min(1, Math.abs(target.bpm - ref.bpm) / 48);
      weightedSim += (1 - bpmDist) * 0.4;
      totalWeight += 0.4;
    }

    if (target.energyScore !== null && ref.energyScore !== null) {
      const eDist = Math.min(1, Math.abs(targetEnergy - ref.energyScore) / 60);
      weightedSim += (1 - eDist) * 0.25;
      totalWeight += 0.25;
    }

    if (
      typeof target.brightness === 'number' &&
      typeof ref.brightness === 'number'
    ) {
      const bDist = Math.min(1, Math.abs(targetBrightness - ref.brightness) / 60);
      weightedSim += (1 - bDist) * 0.2;
      totalWeight += 0.2;
    }

    if (target.danceability !== null && ref.danceability !== null) {
      const dDist = Math.min(1, Math.abs(target.danceability - ref.danceability) / 60);
      weightedSim += (1 - dDist) * 0.1;
      totalWeight += 0.1;
    }

    if (target.year !== null && ref.year !== null) {
      const yDist = Math.min(1, Math.abs(target.year - ref.year) / 25);
      weightedSim += (1 - yDist) * 0.05;
      totalWeight += 0.05;
    }

    if (totalWeight >= 0.35) {
      scored.push({ genre: ref.genre, sim: weightedSim / totalWeight });
    }
  }

  if (scored.length === 0) return null;
  scored.sort((a, b) => b.sim - a.sim);

  const topK = scored.slice(0, Math.min(7, scored.length));
  const voteMap = new Map<string, number>();
  let sumWeight = 0;
  for (const item of topK) {
    if (item.sim < 0.5) continue;
    const w = item.sim * item.sim;
    voteMap.set(item.genre, (voteMap.get(item.genre) || 0) + w);
    sumWeight += w;
  }

  if (sumWeight <= 0) return null;

  let bestGenre = '';
  let bestVote = -1;
  for (const [g, w] of voteMap.entries()) {
    if (w > bestVote) {
      bestVote = w;
      bestGenre = g;
    }
  }

  const confidence = Math.round((bestVote / sumWeight) * topK[0].sim * 100);
  if (!bestGenre || confidence < 45) return null;
  return { genre: bestGenre, confidence };
}

export function resolveEffectiveCurve(
  curve: ProgressiveCurveConfig | undefined,
  autoSchedule: AutoCurveSlot[] = DEFAULT_AUTO_CURVE_SCHEDULE,
  refDate: Date = new Date()
): {
  effectivePreset: FixedCurvePreset | 'Personalizada';
  segments: [number, number, number, number];
  activeSlot?: AutoCurveSlot;
} {
  const safeSchedule =
    autoSchedule && autoSchedule.length > 0 ? autoSchedule : DEFAULT_AUTO_CURVE_SCHEDULE;

  if (!curve || curve.preset === 'Automática') {
    const hour = refDate.getHours();
    const sorted = [...safeSchedule].sort((a, b) => a.startHour - b.startHour);
    let chosen = sorted[sorted.length - 1];
    for (const slot of sorted) {
      if (hour >= slot.startHour) {
        chosen = slot;
      }
    }
    const segs = CURVE_PRESETS[chosen.preset] || CURVE_PRESETS.Equilibrada;
    return {
      effectivePreset: chosen.preset,
      segments: [...segs] as [number, number, number, number],
      activeSlot: chosen,
    };
  }

  if (curve.preset === 'Personalizada') {
    return {
      effectivePreset: 'Personalizada',
      segments: [...curve.segments] as [number, number, number, number],
    };
  }

  const presetSegs = CURVE_PRESETS[curve.preset] || curve.segments;
  return {
    effectivePreset: curve.preset,
    segments: [...presetSegs] as [number, number, number, number],
  };
}
