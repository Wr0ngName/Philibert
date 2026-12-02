/**
 * Speech-to-text model catalogue and audio format constants.
 *
 * Transcription runs locally through a bundled `whisper-cli` binary, which
 * needs a GGML weights file. Those files are far too large to ship inside the
 * installers — the smallest useful one is 75MB and the installers already
 * carry a ~265MB CLI — so they are fetched on first use and cached in the
 * app's user-data directory, the same trade the online Windows installer makes
 * for Node and Git.
 *
 * Why local at all: the Claude API has no audio input modality, so a recording
 * cannot simply be handed to the model — it has to become text on this machine
 * first. Doing that locally keeps the recording on the device, which matches
 * what channel mode exists for.
 */

import type { WhisperModelId } from './types';

/** A GGML model that can be downloaded and used for transcription. */
export interface WhisperModel {
  /** Model identifier, matching the `ggml-<id>.bin` name upstream publishes. */
  id: WhisperModelId;
  /** Label for the settings UI. */
  label: string;
  /** Approximate download size, for telling the user what they are in for. */
  approxBytes: number;
  /** Whether the model only handles English. */
  englishOnly: boolean;
  /** One-line description of the accuracy/speed trade. */
  description: string;
}

export type { WhisperModelId };

const MB = 1024 * 1024;

/**
 * The models offered, smallest first.
 *
 * Deliberately stops at `small`: `medium` is 1.5GB and `large-v3` 3GB, which
 * is not a reasonable first-use download for a dictation box. Sizes are the
 * published figures for the quantised-free `ggml-<id>.bin` files.
 */
export const WHISPER_MODELS: readonly WhisperModel[] = [
  {
    id: 'tiny.en',
    label: 'Tiny (English)',
    approxBytes: 75 * MB,
    englishOnly: true,
    description: 'Fastest, least accurate',
  },
  {
    id: 'tiny',
    label: 'Tiny (multilingual)',
    approxBytes: 75 * MB,
    englishOnly: false,
    description: 'Fastest, least accurate',
  },
  {
    id: 'base.en',
    label: 'Base (English)',
    approxBytes: 142 * MB,
    englishOnly: true,
    description: 'Speed and accuracy',
  },
  {
    id: 'base',
    label: 'Base (multilingual)',
    approxBytes: 142 * MB,
    englishOnly: false,
    description: 'Speed and accuracy',
  },
  {
    id: 'small.en',
    label: 'Small (English)',
    approxBytes: 466 * MB,
    englishOnly: true,
    description: 'Most accurate, slower',
  },
  {
    id: 'small',
    label: 'Small (multilingual)',
    approxBytes: 466 * MB,
    englishOnly: false,
    description: 'Most accurate, slower',
  },
];

/** The model used unless the user picks another. */
export const DEFAULT_WHISPER_MODEL: WhisperModelId = 'base.en';

/** Whether a value names a model in the catalogue. */
export function isWhisperModelId(value: unknown): value is WhisperModelId {
  return typeof value === 'string' && WHISPER_MODELS.some((m) => m.id === value);
}

/** Catalogue entry for an id, or undefined when it names no known model. */
export function whisperModel(id: WhisperModelId): WhisperModel | undefined {
  return WHISPER_MODELS.find((m) => m.id === id);
}

/** The file name a model's weights are stored under, upstream and locally. */
export function whisperModelFileName(id: WhisperModelId): string {
  return `ggml-${id}.bin`;
}

/**
 * Where a model's weights are published.
 *
 * Hugging Face hosts the GGML conversions that whisper.cpp's own
 * `download-ggml-model.sh` pulls from, under the same file names.
 */
export function whisperModelUrl(id: WhisperModelId): string {
  return `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${whisperModelFileName(id)}`;
}

/**
 * Magic number at the start of a GGML weights file.
 *
 * Checked after download because the failure this guards against is not a
 * truncated file but an HTML one: a Hugging Face error page or captive-portal
 * redirect arrives with a 200 and would otherwise be cached as a model and
 * fail cryptically inside the binary on every later run.
 *
 * It is a little-endian uint32, not a string. Spelled as ASCII the constant
 * reads "ggml", but on disk the bytes are `6c 6d 67 67` — "lmgg". Comparing
 * the leading four bytes to the text "ggml" therefore rejects every valid
 * model file, which is exactly what it did.
 */
export const GGML_FILE_MAGIC = 0x67676d6c;

/** Number of bytes {@link isGgmlMagic} needs. */
export const GGML_MAGIC_BYTES = 4;

/**
 * Whether a buffer starts with the GGML magic number.
 *
 * Takes the whole leading chunk rather than a parsed value so the byte-order
 * handling lives in one place and can be tested against real file bytes.
 */
export function isGgmlMagic(leadingBytes: Buffer): boolean {
  if (leadingBytes.length < GGML_MAGIC_BYTES) return false;
  return leadingBytes.readUInt32LE(0) === GGML_FILE_MAGIC;
}

/**
 * Sample rate the audio is resampled to before transcription.
 *
 * whisper.cpp works at 16kHz (`WHISPER_SAMPLE_RATE`). Its CLI decodes through
 * miniaudio and would resample for us, so this is not a correctness
 * requirement — but a microphone typically captures at 48kHz, and converting
 * before the IPC hop makes the payload a third of the size.
 */
export const WHISPER_SAMPLE_RATE = 16000;

/** Language value meaning "let whisper detect it". */
export const WHISPER_AUTO_LANGUAGE = 'auto';

/**
 * The languages whisper transcribes, by the code its `-l` takes, with its
 * own English name for each, in its own order (whisper.cpp's g_lang table,
 * read from the shipped v1.9.5 binary: the same 100, Cantonese last). Shown
 * by Intl.DisplayNames in the user's language where it can; its own name
 * where it cannot — Electron's trimmed ICU names neither `bo` nor `ba`.
 */
export const WHISPER_LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: 'English', zh: 'Chinese', de: 'German', es: 'Spanish', ru: 'Russian', ko: 'Korean', fr: 'French',
  ja: 'Japanese', pt: 'Portuguese', tr: 'Turkish', pl: 'Polish', ca: 'Catalan', nl: 'Dutch', ar: 'Arabic',
  sv: 'Swedish', it: 'Italian', id: 'Indonesian', hi: 'Hindi', fi: 'Finnish', vi: 'Vietnamese', he: 'Hebrew',
  uk: 'Ukrainian', el: 'Greek', ms: 'Malay', cs: 'Czech', ro: 'Romanian', da: 'Danish', hu: 'Hungarian', ta: 'Tamil',
  no: 'Norwegian', th: 'Thai', ur: 'Urdu', hr: 'Croatian', bg: 'Bulgarian', lt: 'Lithuanian', la: 'Latin',
  mi: 'Maori', ml: 'Malayalam', cy: 'Welsh', sk: 'Slovak', te: 'Telugu', fa: 'Persian', lv: 'Latvian', bn: 'Bengali',
  sr: 'Serbian', az: 'Azerbaijani', sl: 'Slovenian', kn: 'Kannada', et: 'Estonian', mk: 'Macedonian', br: 'Breton',
  eu: 'Basque', is: 'Icelandic', hy: 'Armenian', ne: 'Nepali', mn: 'Mongolian', bs: 'Bosnian', kk: 'Kazakh',
  sq: 'Albanian', sw: 'Swahili', gl: 'Galician', mr: 'Marathi', pa: 'Punjabi', si: 'Sinhala', km: 'Khmer',
  sn: 'Shona', yo: 'Yoruba', so: 'Somali', af: 'Afrikaans', oc: 'Occitan', ka: 'Georgian', be: 'Belarusian',
  tg: 'Tajik', sd: 'Sindhi', gu: 'Gujarati', am: 'Amharic', yi: 'Yiddish', lo: 'Lao', uz: 'Uzbek', fo: 'Faroese',
  ht: 'Haitian Creole', ps: 'Pashto', tk: 'Turkmen', nn: 'Nynorsk', mt: 'Maltese', sa: 'Sanskrit',
  lb: 'Luxembourgish', my: 'Myanmar', bo: 'Tibetan', tl: 'Tagalog', mg: 'Malagasy', as: 'Assamese', tt: 'Tatar',
  haw: 'Hawaiian', ln: 'Lingala', ha: 'Hausa', ba: 'Bashkir', jw: 'Javanese', su: 'Sundanese', yue: 'Cantonese',
};

/** The codes of WHISPER_LANGUAGE_NAMES, in whisper's order. */
export const WHISPER_LANGUAGES: readonly string[] = Object.keys(WHISPER_LANGUAGE_NAMES);

/** A language's name in the user's language, or whisper's own when that has none. */
export function whisperLanguageName(code: string, locale: string): string {
  try {
    const name = new Intl.DisplayNames([locale], { type: 'language' }).of(code);
    if (name && name !== code) return name;
  } catch {
    // An unknown locale or code: whisper's own name below.
  }
  return WHISPER_LANGUAGE_NAMES[code] ?? code;
}

/** The language whisper is told for English: the one the English-only models take. */
const ENGLISH = 'en';

/** A model's size, the same in its English-only and multilingual variants: `base` for `base.en`. */
function sizeOf(id: WhisperModelId): string {
  return id.replace(/\.en$/, '');
}

/**
 * The models that fit a language: the English-only ones for English, which
 * are more accurate at the same size; the multilingual ones for any other
 * language, or when it is detected. One per size, smallest first.
 */
export function whisperModelsFor(language: string): readonly WhisperModel[] {
  return WHISPER_MODELS.filter((m) => m.englishOnly === (language === ENGLISH));
}

/** A model of the same size that fits the language (whisperModelsFor): itself when it does. */
export function whisperModelForLanguage(id: WhisperModelId, language: string): WhisperModelId {
  const fitting = whisperModelsFor(language);
  return fitting.find((m) => m.id === id)?.id ?? fitting.find((m) => sizeOf(m.id) === sizeOf(id))?.id ?? fitting[0].id;
}

/**
 * The models to keep downloaded: the one dictation transcribes with — the
 * variant that fits the language (whisperModelForLanguage) — or none while
 * dictation is off. Any other is deleted (SpeechService.removeModelsExcept).
 */
export function whisperModelsToKeep(settings: { speechEnabled: boolean; speechModel: WhisperModelId; speechLanguage: string }): WhisperModelId[] {
  return settings.speechEnabled ? [whisperModelForLanguage(settings.speechModel, settings.speechLanguage)] : [];
}

/**
 * The dictation language to start with for a locale (`fr-FR`, `pt-BR`): its
 * language when whisper has it, detected otherwise.
 */
export function whisperLanguageForLocale(locale: string): string {
  const language = locale.toLowerCase().split(/[-_]/)[0];
  return WHISPER_LANGUAGES.includes(language) ? language : WHISPER_AUTO_LANGUAGE;
}

/** Outcome of a transcription attempt. */
export interface TranscriptionResult {
  /** The transcribed text, trimmed. Empty when the audio held no speech. */
  text: string;
  /** How long the binary took, for surfacing slow models to the user. */
  durationMs: number;
}

/** Progress of a model download, as reported to the renderer. */
export interface ModelDownloadProgress {
  model: WhisperModelId;
  receivedBytes: number;
  /** Total size when the server reported one, else null. */
  totalBytes: number | null;
}
