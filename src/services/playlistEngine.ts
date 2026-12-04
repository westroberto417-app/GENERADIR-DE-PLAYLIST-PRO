import { db, getSettings } from '../db/database';
import {
  DEFAULT_INTELLIGENCE_CONFIG,
  DEFAULT_VOICE_WEIGHTS,
  type IntensityLevel,
  type PlaylistGeneratorConfig,
  type PlaylistItem,
  type TrackRecord,
  type VoiceType,
} from '../types/studio';
import { normalizeText } from './metadataParser';
import {
  estimateArtistVoice,
  getTrackBrightness,
  resolveEffectiveCurve,
} from './voiceAndGenreInference';

export interface GenerationResult {
  items: PlaylistItem[];
  musicCount: number;
  spotCount: number;
  totalDuration: number;
  warnings: string[];
  eligiblePoolCount: number;
}

function intensityToNumeric(intensity: IntensityLevel | null): number {
  switch (intensity) {
    case 'Muy suave':
      return 18;
    case 'Suave':
      return 36;
    case 'Media':
      return 55;
    case 'Alta':
      return 76;
    case 'Muy alta':
      return 92;
    default:
      return 50;
  }
}

function getTrackEnergyMetric(t: TrackRecord): number {
  if (typeof t.energyScore === 'number') return t.energyScore;
  return intensityToNumeric(t.intensity);
}

function shuffleArray<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function resolveGenreWeight(
  genre: string,
  weightsMap?: Record<string, number>
): number {
  if (!weightsMap) return 3;
  if (typeof weightsMap[genre] === 'number') return weightsMap[genre];
  const norm = normalizeText(genre);
  for (const [k, v] of Object.entries(weightsMap)) {
    if (normalizeText(k) === norm && typeof v === 'number') {
      return v;
    }
  }
  return 3;
}

function resolveTrackVoice(
  track: Pick<TrackRecord, 'artist' | 'voiceType'>,
  artistVoices?: Record<string, VoiceType | null>
): VoiceType | null {
  if (track.voiceType) return track.voiceType;
  return estimateArtistVoice(track.artist, artistVoices).voiceType;
}

function trackToItem(track: TrackRecord, isSpot: boolean): PlaylistItem {
  return {
    uid: `${track.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    trackId: track.id,
    isSpot,
    title: track.title,
    artist: track.artist,
    duration: track.duration > 0 ? track.duration : 180,
    bpm: track.bpm,
    intensity: track.intensity,
    energyScore: track.energyScore ?? getTrackEnergyMetric(track),
    brightness: track.brightness ?? null,
    voiceType: track.voiceType ?? null,
    size: track.size,
    genre: track.genre,
    folderId: track.folderId,
    relativePath: track.relativePath,
    fileName: track.fileName,
    accessible: track.accessible,
  };
}

export function matchesTrackFilters(
  track: TrackRecord,
  cfg: PlaylistGeneratorConfig,
  effectiveGenreWeights?: Record<string, number>,
  artistVoices?: Record<string, VoiceType | null>
): boolean {
  // Never allow spot folder tracks inside the normal music pool
  if (track.isSpotFolder) return false;

  // Never allow tracks explicitly marked as "🚫 Nunca"
  if (track.preference === 'never') return false;

  if (cfg.sourceScope === 'folder' && cfg.sourceFolderId) {
    if (track.folderId !== cfg.sourceFolderId) return false;
  }

  if (
    cfg.maxTrackDurationSec !== null &&
    cfg.maxTrackDurationSec !== undefined &&
    cfg.maxTrackDurationSec > 0 &&
    track.duration > cfg.maxTrackDurationSec
  ) {
    return false;
  }

  const genreNorm = normalizeText(track.genre);
  if (cfg.allowedGenres.length > 0) {
    const ok = cfg.allowedGenres.some((g) => genreNorm.includes(normalizeText(g)));
    if (!ok) return false;
  }
  if (cfg.excludedGenres.length > 0) {
    const bad = cfg.excludedGenres.some((g) => genreNorm.includes(normalizeText(g)));
    if (bad) return false;
  }

  // Genre weight === 0 excludes that genre
  const gWeights = effectiveGenreWeights ?? cfg.genreWeights;
  if (gWeights && resolveGenreWeight(track.genre, gWeights) === 0) {
    return false;
  }

  // Voice weight === 0 excludes that interpreter type
  if (cfg.voiceWeights) {
    const voice = resolveTrackVoice(track, artistVoices);
    if (voice === 'female' && cfg.voiceWeights.female === 0) return false;
    if (voice === 'male' && cfg.voiceWeights.male === 0) return false;
    if (voice === 'group' && cfg.voiceWeights.group === 0) return false;
  }

  if (cfg.decades.length > 0 && !cfg.decades.includes(track.decade)) {
    return false;
  }

  if (cfg.years && cfg.years.length > 0 && (!track.year || !cfg.years.includes(track.year))) {
    return false;
  }

  const artistNorm = normalizeText(track.artist);
  if (cfg.includedArtists.length > 0) {
    const ok = cfg.includedArtists.some((a) => artistNorm.includes(normalizeText(a)));
    if (!ok) return false;
  }
  if (cfg.excludedArtists.length > 0) {
    const bad = cfg.excludedArtists.some((a) => artistNorm.includes(normalizeText(a)));
    if (bad) return false;
  }

  if (cfg.bpmMin !== null && (track.bpm === null || track.bpm < cfg.bpmMin)) {
    return false;
  }
  if (cfg.bpmMax !== null && (track.bpm === null || track.bpm > cfg.bpmMax)) {
    return false;
  }

  const energy = getTrackEnergyMetric(track);
  if (cfg.energyMin !== null && energy < cfg.energyMin) return false;
  if (cfg.energyMax !== null && energy > cfg.energyMax) return false;

  if (cfg.energyLevels && cfg.energyLevels.length > 0) {
    if (!track.energyLevel || !cfg.energyLevels.includes(track.energyLevel)) {
      return false;
    }
  }

  if (cfg.intensities.length > 0) {
    if (!track.intensity || !cfg.intensities.includes(track.intensity)) {
      return false;
    }
  }

  if (cfg.moods.length > 0) {
    const moodNorm = normalizeText(track.mood);
    const ok = cfg.moods.some((m) => moodNorm === normalizeText(m));
    if (!ok) return false;
  }

  return true;
}

function getSegmentTargetEnergy(progress: number, segments: [number, number, number, number]): number {
  if (progress < 0.2) return segments[0];
  if (progress < 0.5) return segments[1];
  if (progress < 0.85) return segments[2];
  return segments[3];
}

interface ScoringContext {
  cfg: PlaylistGeneratorConfig;
  targetEnergy: number;
  prevTrack: TrackRecord | null;
  nextTrack: TrackRecord | null;
  genreCounts: Map<string, number>;
  selectedCount: number;
  effectiveGenreWeights: Record<string, number>;
  artistVoices?: Record<string, VoiceType | null>;
}

function scoreCandidateTrack(cand: TrackRecord, ctx: ScoringContext): number {
  const { cfg, targetEnergy, prevTrack, nextTrack, genreCounts, selectedCount } = ctx;
  const voiceCfg = { ...DEFAULT_VOICE_WEIGHTS, ...(cfg.voiceWeights || {}) };
  const intel = { ...DEFAULT_INTELLIGENCE_CONFIG, ...(cfg.intelligence || {}) };

  let score = 0;

  // 1. Track Preference (★ Favoritos salen más)
  if (cand.preference === 'favorite') {
    score += 34;
  }

  // 2. Genre Weight (0..5, default 3)
  const gw = resolveGenreWeight(cand.genre, ctx.effectiveGenreWeights);
  score += (gw - 3) * 10;

  // 3. Voice Weight & Alternation (♀ / ♂ / 👥)
  const candVoice = resolveTrackVoice(cand, ctx.artistVoices);
  if (candVoice === 'female') score += (voiceCfg.female - 3) * 8;
  else if (candVoice === 'male') score += (voiceCfg.male - 3) * 8;
  else if (candVoice === 'group') score += (voiceCfg.group - 3) * 8;

  if (voiceCfg.alternateVoices && prevTrack && candVoice) {
    const prevVoice = resolveTrackVoice(prevTrack, ctx.artistVoices);
    if (prevVoice) {
      score += candVoice !== prevVoice ? 22 : -20;
    }
  }
  if (voiceCfg.alternateVoices && nextTrack && candVoice) {
    const nextVoice = resolveTrackVoice(nextTrack, ctx.artistVoices);
    if (nextVoice) {
      score += candVoice !== nextVoice ? 12 : -10;
    }
  }

  // 4. Genre Variety (0..100)
  if (cfg.mode !== 'Por género' && intel.genreVariety > 0 && selectedCount > 0) {
    const candGenreNorm = normalizeText(cand.genre);
    if (prevTrack && normalizeText(prevTrack.genre) === candGenreNorm) {
      score -= 0.32 * intel.genreVariety;
    }
    const priorUses = genreCounts.get(candGenreNorm) || 0;
    const share = priorUses / Math.max(1, selectedCount);
    score -= share * intel.genreVariety * 0.55;
  }

  // 5. Smooth Transitions (0..100): BPM + Energy + Spectral Brightness
  const candEnergy = getTrackEnergyMetric(cand);
  const candBrightness = getTrackBrightness(cand);
  if (prevTrack && intel.smoothTransitions > 0) {
    const factor = intel.smoothTransitions / 100;
    if (prevTrack.bpm !== null && cand.bpm !== null) {
      const bpmDiff = Math.abs(cand.bpm - prevTrack.bpm);
      score += (1 - Math.min(1, bpmDiff / 40)) * 28 * factor;
    }
    const eDiff = Math.abs(candEnergy - getTrackEnergyMetric(prevTrack));
    score += (1 - Math.min(1, eDiff / 55)) * 24 * factor;

    const bDiff = Math.abs(candBrightness - getTrackBrightness(prevTrack));
    score += (1 - Math.min(1, bDiff / 60)) * 14 * factor;
  }
  if (nextTrack && intel.smoothTransitions > 0) {
    const factor = (intel.smoothTransitions / 100) * 0.65;
    if (nextTrack.bpm !== null && cand.bpm !== null) {
      const bpmDiff = Math.abs(cand.bpm - nextTrack.bpm);
      score += (1 - Math.min(1, bpmDiff / 40)) * 24 * factor;
    }
    const eDiff = Math.abs(candEnergy - getTrackEnergyMetric(nextTrack));
    score += (1 - Math.min(1, eDiff / 55)) * 20 * factor;
  }

  // 6. Style Contrast (0..100)
  if (prevTrack && intel.styleContrast > 0) {
    const cFactor = intel.styleContrast / 100;
    const diffMood = normalizeText(cand.mood) !== normalizeText(prevTrack.mood);
    const diffGenre = normalizeText(cand.genre) !== normalizeText(prevTrack.genre);
    if (diffMood) score += 14 * cFactor;
    if (diffGenre) score += 8 * cFactor;
  }

  // 7. Energy Curve Alignment
  const curveDiff = Math.abs(candEnergy - targetEnergy);
  if (cfg.mode === 'Progresivo') {
    score -= curveDiff * 0.95;
  } else if (cfg.mode === 'Combinado') {
    score -= curveDiff * 0.45;
  } else {
    // Even outside 'Progresivo', gently follow the radio's time-of-day energy curve
    score -= curveDiff * 0.22;
  }

  // 8. Mode-Specific Nuances
  if (cfg.mode === 'Por BPM') {
    if (prevTrack?.bpm && cand.bpm) {
      score -= Math.abs(cand.bpm - prevTrack.bpm) * 1.1;
    } else if (cand.bpm !== null) {
      score += (140 - Math.min(140, cand.bpm)) * 0.15;
    }
  } else if (cfg.mode === 'Por intensidad') {
    score -= candEnergy * 0.35;
  } else if (cfg.mode === 'Por género') {
    if (prevTrack && normalizeText(prevTrack.genre) === normalizeText(cand.genre)) {
      score += 38;
    }
  } else if (cfg.mode === 'Por década') {
    if (prevTrack?.decade && cand.decade === prevTrack.decade) {
      score += 24;
    } else if (cand.year !== null) {
      score += (2030 - cand.year) * 0.12;
    }
  } else if (cfg.mode === 'Por ambiente' || cfg.mode === 'Combinado') {
    if (prevTrack?.mood && cand.mood === prevTrack.mood) {
      score += 20;
    }
  }

  // 9. Surprise / Randomness (0..100)
  if (intel.surpriseFactor > 0) {
    score += (Math.random() - 0.5) * (intel.surpriseFactor * 0.48);
  }

  return score;
}

export async function generateSmartPlaylist(
  cfg: PlaylistGeneratorConfig
): Promise<GenerationResult> {
  const warnings: string[] = [];
  const [allTracks, settings] = await Promise.all([
    db.tracks.toArray(),
    getSettings(),
  ]);
  const musicOnly = allTracks.filter((t) => !t.isSpotFolder);
  const effectiveGenreWeights: Record<string, number> = {
    ...(settings.genreWeights || {}),
    ...(cfg.genreWeights || {}),
  };
  const artistVoices = settings.artistVoices || {};
  const effectiveCurve = resolveEffectiveCurve(
    cfg.progressiveCurve,
    settings.autoCurveSchedule
  );

  const scopedMusic =
    cfg.sourceScope === 'folder' && cfg.sourceFolderId
      ? musicOnly.filter((t) => t.folderId === cfg.sourceFolderId)
      : musicOnly;

  if (cfg.sourceScope === 'folder' && !cfg.sourceFolderId) {
    return {
      items: [],
      musicCount: 0,
      spotCount: 0,
      totalDuration: 0,
      warnings: ['Selecciona una carpeta específica de música para mezclar desde ahí.'],
      eligiblePoolCount: 0,
    };
  }

  if (scopedMusic.length === 0) {
    return {
      items: [],
      musicCount: 0,
      spotCount: 0,
      totalDuration: 0,
      warnings: [
        cfg.sourceScope === 'folder'
          ? 'La carpeta seleccionada no contiene canciones musicales en el catálogo.'
          : 'No hay canciones musicales en la biblioteca. Importa una carpeta primero.',
      ],
      eligiblePoolCount: 0,
    };
  }

  // Filter by metadata/DSP/weight/preference criteria
  let candidates = scopedMusic.filter((t) =>
    matchesTrackFilters(t, cfg, effectiveGenreWeights, artistVoices)
  );

  if (candidates.length === 0) {
    const accessibleCount = scopedMusic.filter((t) => t.accessible).length;
    if (accessibleCount === 0) {
      warnings.push(
        cfg.sourceScope === 'folder'
          ? 'Las pistas de la carpeta seleccionada están marcadas como inaccesibles. Re-conéctala antes de generar.'
          : 'Todas las pistas están marcadas como inaccesibles en esta sesión. Re-vincula la carpeta en Biblioteca.'
      );
    } else if (cfg.intensities.length > 0 || cfg.moods.length > 0 || (cfg.energyLevels?.length || 0) > 0) {
      const hasDsp = musicOnly.some((t) => t.intensity !== null || (t.mood && t.mood !== 'Desconocido'));
      if (!hasDsp) {
        warnings.push(
          'Los filtros de Intensidad/Ambiente/Energía requieren análisis "DSP Completo". Limpia esos filtros o ejecuta "DSP Completo" en el Analizador.'
        );
      } else {
        warnings.push('Ninguna canción coincide con los filtros de género, pesos, voces, BPM, década o ambiente.');
      }
    } else {
      warnings.push('Ninguna canción real de tu biblioteca cumple todos los filtros, pesos y exclusiones seleccionados.');
    }
  }

  // Filter inaccessible tracks cleanly with warning if some were excluded
  const accessibleCandidates = candidates.filter((t) => t.accessible);
  if (accessibleCandidates.length < candidates.length) {
    warnings.push(
      `Se omitieron ${candidates.length - accessibleCandidates.length} canciones marcadas como inaccesibles en esta sesión.`
    );
  }
  candidates = accessibleCandidates;

  // Anti-repetition history check
  const lastUsedAtMap = new Map<string, number>();
  let cooldownFallbackCandidates: TrackRecord[] = [];
  if (cfg.respectAntiRepeat && cfg.antiRepeatHours > 0) {
    const cutoff = Date.now() - cfg.antiRepeatHours * 3600 * 1000;
    const recentUsage = await db.usageHistory.where('usedAt').above(cutoff).toArray();
    for (const u of recentUsage) {
      const prev = lastUsedAtMap.get(u.trackId) ?? 0;
      if (u.usedAt > prev) lastUsedAtMap.set(u.trackId, u.usedAt);
    }
    const recentTrackIds = new Set(recentUsage.map((u) => u.trackId));
    const filteredByHistory = candidates.filter((t) => !recentTrackIds.has(t.id));
    if (cfg.fallbackToOldestOnExhaust) {
      const bucketMs = 30 * 60 * 1000;
      const jitterMap = new Map<string, number>();
      cooldownFallbackCandidates = candidates
        .filter((t) => recentTrackIds.has(t.id))
        .sort((a, b) => {
          const bucketA = Math.floor((lastUsedAtMap.get(a.id) ?? 0) / bucketMs);
          const bucketB = Math.floor((lastUsedAtMap.get(b.id) ?? 0) / bucketMs);
          if (bucketA !== bucketB) return bucketA - bucketB;
          let ja = jitterMap.get(a.id);
          if (ja === undefined) {
            ja = Math.random();
            jitterMap.set(a.id, ja);
          }
          let jb = jitterMap.get(b.id);
          if (jb === undefined) {
            jb = Math.random();
            jitterMap.set(b.id, jb);
          }
          return ja - jb;
        });
    }
    if (filteredByHistory.length === 0 && candidates.length > 0 && !cfg.fallbackToOldestOnExhaust) {
      warnings.push(
        `Todas las ${candidates.length} canciones elegibles fueron usadas en las últimas ${cfg.antiRepeatHours}h. Ajusta la ventana anti-repetición o desactiva "Excluir canciones usadas".`
      );
    }
    candidates = filteredByHistory;
  }

  const eligiblePoolCount = candidates.length + cooldownFallbackCandidates.length;
  if (eligiblePoolCount === 0) {
    return {
      items: [],
      musicCount: 0,
      spotCount: 0,
      totalDuration: 0,
      warnings:
        warnings.length > 0
          ? warnings
          : ['Ninguna canción real de tu biblioteca cumple todos los filtros seleccionados.'],
      eligiblePoolCount: 0,
    };
  }

  // Load isolated Spots pool if enabled
  let spotPool: TrackRecord[] = [];
  if (cfg.spots.enabled) {
    if (!cfg.spots.spotFolderId) {
      warnings.push('Mezclador de spots activado pero no se ha seleccionado ninguna carpeta de spots.');
    } else {
      spotPool = allTracks.filter(
        (t) => t.folderId === cfg.spots.spotFolderId && t.accessible
      );
      if (spotPool.length === 0) {
        warnings.push('La carpeta de spots seleccionada no contiene archivos accesibles.');
      }
    }
  }

  const freshShuffled = shuffleArray(candidates);
  const combinedPool = [...freshShuffled, ...cooldownFallbackCandidates];
  const selectedMusic: TrackRecord[] = [];
  const usedIds = new Set<string>();
  const usedSongSignatures = new Set<string>();
  const usedArtists = new Set<string>();
  const genreCounts = new Map<string, number>();

  const targetSec = cfg.targetDurationMin * 60;
  const targetBytes = Math.max(10, cfg.targetSizeMb || 250) * 1024 * 1024;
  const enforceNoRepeatTracks = cfg.noRepeatTracks !== false;
  const enforceNoRepeatArtists = Boolean(cfg.noRepeatArtists);
  const albumSeparation = Math.max(0, cfg.albumSeparation ?? 1);

  let currentMusicSec = 0;
  let currentMusicBytes = 0;
  let relaxedSeparationWarned = false;
  let usedCooldownPool = false;
  let cooldownUsedCount = 0;

  const isTargetReached = () => {
    if (cfg.targetType === 'count') return selectedMusic.length >= cfg.targetCount;
    if (cfg.targetType === 'duration') return currentMusicSec >= targetSec;
    if (cfg.targetType === 'sizeMb') return currentMusicBytes >= targetBytes;
    return selectedMusic.length >= cfg.targetCount && currentMusicSec >= targetSec;
  };

  const getSongSignature = (track: TrackRecord): string => {
    const titleNorm = normalizeText(track.title);
    const artistNorm = normalizeText(track.artist);
    if (titleNorm && artistNorm && artistNorm !== 'desconocido') {
      return `${artistNorm}::${titleNorm}`;
    }
    return track.duplicateKey || track.id;
  };

  const canUseTrack = (track: TrackRecord, allowReuse = false): boolean => {
    if (enforceNoRepeatTracks) {
      if (usedIds.has(track.id)) return false;
      if (usedSongSignatures.has(getSongSignature(track))) return false;
      if (track.duplicateKey && usedSongSignatures.has(`dup:${track.duplicateKey}`)) return false;
      return true;
    }
    if (!allowReuse && usedIds.has(track.id)) return false;
    if (allowReuse && combinedPool.length > 1 && selectedMusic.length > 0) {
      const last = selectedMusic[selectedMusic.length - 1];
      if (last.id === track.id) return false;
    }
    return true;
  };

  const canUseArtist = (artist: string): boolean => {
    const norm = normalizeText(artist);
    if (!norm || norm === 'desconocido') return true;
    if (enforceNoRepeatArtists) {
      return !usedArtists.has(norm);
    }
    if (cfg.artistSeparation <= 0) return true;
    const recentSlice = selectedMusic.slice(-cfg.artistSeparation);
    return !recentSlice.some((prev) => normalizeText(prev.artist) === norm);
  };

  const canUseAlbum = (album: string): boolean => {
    if (albumSeparation <= 0) return true;
    const norm = normalizeText(album);
    if (!norm || norm === 'sin album' || norm === 'desconocido') return true;
    const recentSlice = selectedMusic.slice(-albumSeparation);
    return !recentSlice.some((prev) => normalizeText(prev.album) === norm);
  };

  let reusedPoolWarned = false;
  const maxIterations = Math.max(combinedPool.length * 4, cfg.targetCount + 50, 200);
  let iterations = 0;

  while (!isTargetReached() && iterations < maxIterations) {
    iterations++;
    if (enforceNoRepeatTracks && usedIds.size >= combinedPool.length) {
      break;
    }

    let progress = 0;
    if (cfg.targetType === 'count') {
      progress = selectedMusic.length / Math.max(1, cfg.targetCount);
    } else if (cfg.targetType === 'sizeMb') {
      progress = Math.min(0.99, currentMusicBytes / Math.max(1, targetBytes));
    } else {
      progress = Math.min(0.99, currentMusicSec / Math.max(1, targetSec));
    }

    let activePool = usedCooldownPool ? combinedPool : freshShuffled;
    let available = activePool.filter(
      (t) => canUseTrack(t, false) && canUseArtist(t.artist) && canUseAlbum(t.album)
    );

    // If strict album separation left nothing in active pool, try relaxing album separation first
    if (available.length === 0 && albumSeparation > 0) {
      available = activePool.filter((t) => canUseTrack(t, false) && canUseArtist(t.artist));
    }

    if (available.length === 0 && !usedCooldownPool && cooldownFallbackCandidates.length > 0) {
      usedCooldownPool = true;
      activePool = cooldownFallbackCandidates;
      available = activePool.filter(
        (t) => canUseTrack(t, false) && canUseArtist(t.artist) && canUseAlbum(t.album)
      );
      if (available.length === 0 && albumSeparation > 0) {
        available = activePool.filter((t) => canUseTrack(t, false) && canUseArtist(t.artist));
      }
    }

    if (available.length === 0 && !enforceNoRepeatTracks) {
      available = shuffleArray(combinedPool).filter(
        (t) => canUseTrack(t, true) && canUseArtist(t.artist)
      );
      if (available.length > 0 && !reusedPoolWarned) {
        warnings.push(
          'Se reutilizaron temas del pool disponible para completar la meta (opción "No repetir temas" desactivada).'
        );
        reusedPoolWarned = true;
      }
    }

    if (available.length === 0) {
      if (!enforceNoRepeatArtists) {
        const remainingUnused = combinedPool.filter((t) => canUseTrack(t, false));
        const remainingReusable =
          remainingUnused.length > 0 || enforceNoRepeatTracks
            ? remainingUnused
            : shuffleArray(combinedPool).filter((t) => canUseTrack(t, true));
        if (remainingReusable.length > 0) {
          if (!relaxedSeparationWarned && cfg.artistSeparation > 0) {
            warnings.push(
              `Separación de artista (${cfg.artistSeparation} pistas) relajada en el tramo final por tamaño del pool disponible.`
            );
            relaxedSeparationWarned = true;
          }
          available = remainingReusable;
        } else {
          break;
        }
      } else {
        if (combinedPool.some((t) => canUseTrack(t, !enforceNoRepeatTracks))) {
          warnings.push(
            'Se detuvo la mezcla al alcanzar todos los cantantes únicos disponibles (regla "No repetir cantantes" activa).'
          );
        }
        break;
      }
    }

    const prevTrack = selectedMusic.length > 0 ? selectedMusic[selectedMusic.length - 1] : null;
    const targetEnergy = getSegmentTargetEnergy(progress, effectiveCurve.segments);

    const scoringCtx: ScoringContext = {
      cfg,
      targetEnergy,
      prevTrack,
      nextTrack: null,
      genreCounts,
      selectedCount: selectedMusic.length,
      effectiveGenreWeights,
      artistVoices,
    };

    let chosen = available[0];
    let bestScore = -Infinity;
    for (const cand of available) {
      const s = scoreCandidateTrack(cand, scoringCtx);
      if (s > bestScore) {
        bestScore = s;
        chosen = cand;
      }
    }

    if (lastUsedAtMap.has(chosen.id)) {
      cooldownUsedCount++;
    }
    usedIds.add(chosen.id);
    if (enforceNoRepeatTracks) {
      usedSongSignatures.add(getSongSignature(chosen));
      if (chosen.duplicateKey) {
        usedSongSignatures.add(`dup:${chosen.duplicateKey}`);
      }
    }
    const chosenArtistNorm = normalizeText(chosen.artist);
    if (chosenArtistNorm && chosenArtistNorm !== 'desconocido') {
      usedArtists.add(chosenArtistNorm);
    }
    const gNorm = normalizeText(chosen.genre);
    genreCounts.set(gNorm, (genreCounts.get(gNorm) || 0) + 1);

    selectedMusic.push(chosen);
    currentMusicSec += chosen.duration > 0 ? chosen.duration : 180;
    currentMusicBytes += Math.max(0, chosen.size || 4 * 1024 * 1024);
  }

  if (cooldownUsedCount > 0) {
    warnings.push(
      `Se completaron ${cooldownUsedCount} pista(s) con las canciones usadas hace más tiempo al agotarse las pistas sin uso en las últimas ${cfg.antiRepeatHours}h.`
    );
  }

  if (!isTargetReached()) {
    if (cfg.targetType === 'count') {
      warnings.push(
        `Solo se pudieron seleccionar ${selectedMusic.length} de ${cfg.targetCount} canciones solicitadas con los filtros actuales.`
      );
    } else if (cfg.targetType === 'sizeMb') {
      const actualMb = Math.round(currentMusicBytes / (1024 * 1024));
      warnings.push(
        `Tamaño alcanzado: ${actualMb} MB de ${cfg.targetSizeMb || 250} MB solicitados (sin canciones adicionales elegibles).`
      );
    } else {
      warnings.push(
        `Duración alcanzada: ${Math.round(currentMusicSec / 60)} min de ${cfg.targetDurationMin} min solicitados (sin canciones adicionales elegibles).`
      );
    }
  }

  // Interleave Spots / Jingles / Pisadores cleanly
  const finalItems: PlaylistItem[] = [];
  let spotSeqIdx = 0;
  let lastSpotId = '';

  const pickNextSpot = (): TrackRecord | null => {
    if (spotPool.length === 0) return null;
    if (cfg.spots.rotationMode === 'sequential') {
      const spot = spotPool[spotSeqIdx % spotPool.length];
      spotSeqIdx++;
      return spot;
    }
    if (spotPool.length === 1) return spotPool[0];
    const poolWithoutLast = spotPool.filter((s) => s.id !== lastSpotId);
    const picked = poolWithoutLast[Math.floor(Math.random() * poolWithoutLast.length)];
    lastSpotId = picked.id;
    return picked;
  };

  if (cfg.spots.enabled && spotPool.length > 0 && cfg.spots.insertIntroAtStart) {
    const intro = pickNextSpot();
    if (intro) finalItems.push(trackToItem(intro, true));
  }

  const everyN = Math.max(1, cfg.spots.everyNSongs || 3);
  selectedMusic.forEach((track, idx) => {
    finalItems.push(trackToItem(track, false));
    if (
      cfg.spots.enabled &&
      spotPool.length > 0 &&
      (idx + 1) % everyN === 0 &&
      idx < selectedMusic.length - 1
    ) {
      const spot = pickNextSpot();
      if (spot) finalItems.push(trackToItem(spot, true));
    }
  });

  const totalDuration = finalItems.reduce((sum, it) => sum + it.duration, 0);
  const spotCount = finalItems.filter((it) => it.isSpot).length;
  const musicCount = finalItems.length - spotCount;

  return {
    items: finalItems,
    musicCount,
    spotCount,
    totalDuration,
    warnings,
    eligiblePoolCount,
  };
}

/**
 * Finds the highest-scoring accessible replacement track for a specific item
 * already placed in the preview playlist ("🔄 Cambiar tema por la mejor alternativa").
 */
export async function findBestAlternativeTrack(
  targetUid: string,
  currentItems: PlaylistItem[],
  cfg: PlaylistGeneratorConfig
): Promise<PlaylistItem | null> {
  const targetIdx = currentItems.findIndex((it) => it.uid === targetUid);
  if (targetIdx === -1) return null;
  const targetItem = currentItems[targetIdx];

  const [allTracks, settings] = await Promise.all([
    db.tracks.toArray(),
    getSettings(),
  ]);

  // If it's a spot, swap cleanly with another accessible spot from the same spot folder
  if (targetItem.isSpot) {
    const spots = allTracks.filter(
      (t) =>
        t.isSpotFolder &&
        t.accessible &&
        t.id !== targetItem.trackId &&
        (!cfg.spots.spotFolderId || t.folderId === cfg.spots.spotFolderId)
    );
    if (spots.length === 0) return null;
    const chosenSpot = spots[Math.floor(Math.random() * spots.length)];
    return trackToItem(chosenSpot, true);
  }

  const effectiveGenreWeights: Record<string, number> = {
    ...(settings.genreWeights || {}),
    ...(cfg.genreWeights || {}),
  };
  const artistVoices = settings.artistVoices || {};
  const effectiveCurve = resolveEffectiveCurve(
    cfg.progressiveCurve,
    settings.autoCurveSchedule
  );

  const usedIds = new Set(currentItems.map((it) => it.trackId));
  const trackMap = new Map(allTracks.map((t) => [t.id, t]));

  let prevTrack: TrackRecord | null = null;
  for (let i = targetIdx - 1; i >= 0; i--) {
    if (!currentItems[i].isSpot) {
      prevTrack = trackMap.get(currentItems[i].trackId) || null;
      break;
    }
  }
  let nextTrack: TrackRecord | null = null;
  for (let i = targetIdx + 1; i < currentItems.length; i++) {
    if (!currentItems[i].isSpot) {
      nextTrack = trackMap.get(currentItems[i].trackId) || null;
      break;
    }
  }

  const genreCounts = new Map<string, number>();
  for (const it of currentItems) {
    if (!it.isSpot && it.uid !== targetUid) {
      const gn = normalizeText(it.genre);
      genreCounts.set(gn, (genreCounts.get(gn) || 0) + 1);
    }
  }

  const pool = allTracks.filter(
    (t) =>
      !t.isSpotFolder &&
      t.accessible &&
      !usedIds.has(t.id) &&
      matchesTrackFilters(t, cfg, effectiveGenreWeights, artistVoices)
  );

  if (pool.length === 0) return null;

  // Prefer respecting neighbor artists when possible
  const prevArtist = prevTrack ? normalizeText(prevTrack.artist) : '';
  const nextArtist = nextTrack ? normalizeText(nextTrack.artist) : '';
  const withoutNeighborArtist = pool.filter((t) => {
    const a = normalizeText(t.artist);
    if (!a || a === 'desconocido') return true;
    return a !== prevArtist && a !== nextArtist;
  });
  const finalPool = withoutNeighborArtist.length > 0 ? withoutNeighborArtist : pool;

  const musicItems = currentItems.filter((it) => !it.isSpot);
  const musicIndex = Math.max(0, musicItems.findIndex((it) => it.uid === targetUid));
  const progress = musicItems.length > 1 ? musicIndex / (musicItems.length - 1) : 0.5;
  const targetEnergy = getSegmentTargetEnergy(progress, effectiveCurve.segments);

  const scoringCtx: ScoringContext = {
    cfg,
    targetEnergy,
    prevTrack,
    nextTrack,
    genreCounts,
    selectedCount: Math.max(1, musicItems.length - 1),
    effectiveGenreWeights,
    artistVoices,
  };

  let best = finalPool[0];
  let bestScore = -Infinity;
  for (const cand of finalPool) {
    const s = scoreCandidateTrack(cand, scoringCtx);
    if (s > bestScore) {
      bestScore = s;
      best = cand;
    }
  }

  return trackToItem(best, false);
}

