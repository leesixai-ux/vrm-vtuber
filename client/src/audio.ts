// 播 WW 把聲（由 Open LLM VTuber 驗證過嘅播放修法移植）。
//
// 之前淨係用 new Audio(blobUrl).play()，而且係合成完（撳掣之後
// 幾秒）先播：iPhone webview 唔俾非手勢播放、靜音掣又會靜咗
// 佢，play() 俾人拒絕之後跌去瀏覽器聲，嗰個一樣唔喺手勢入面，
// 結果聲檔整好晒都係靜嘅。而家：
// 1. 宣告 playback audio session，靜音掣唔再靜咗台詞（iOS 16.4+）；
// 2. 每次撳掣（送訊息／試聽／任何 tap）喺手勢入面解鎖
//    AudioContext + <audio>，之後回覆到先播都出到聲；
// 3. Fish 嘅 WAV 自己拆 PCM（iPhone decodeAudioData 對連
//    fshw/fact chunk 嘅 WAV 會拒絕，唔係檔案壞）；
// 4. WebAudio 播唔到就跌去 <audio> 後備路播同一句；
// 5. 兩條路都播唔到就回報 failed，唔會當播咗（唔標 played）。

let context: AudioContext | null = null;
let current: AudioBufferSourceNode | null = null;
let currentElement: HTMLAudioElement | null = null;
let currentElementUrl: string | null = null;
let currentElementFinish: ((ok: boolean) => void) | null = null;

export type PlayResult = "webaudio" | "element" | "failed";

/**
 * iPhone 靜音掣會靜咗 WebAudio（台詞聽唔到，但畫面照播完）；
 * 宣告 playback audio session 先唔受靜音掣影響（iOS 16.4+）。
 * 唔支援嘅瀏覽器靜靜忽略，仲有下面嘅 <audio> 後備路。
 */
export function claimPlaybackSession(): void {
  try {
    const session = (navigator as { audioSession?: { type: string } }).audioSession;
    if (session) session.type = "playback";
  } catch {
    // 舊瀏覽器冇呢個 API
  }
}

function graph(): AudioContext {
  if (!context) {
    claimPlaybackSession();
    context = new AudioContext();
  }
  return context;
}

/** 喺撳嗰陣叫（手勢入面）。俾返而家播唔播到聲。 */
export async function unlockAudio(): Promise<boolean> {
  claimPlaybackSession();
  const ctx = graph();
  if (ctx.state === "running") return true;
  // 喺手勢入面順手解鎖 <audio> 播放：WebAudio 之後俾系統
  // suspended／打斷嗰陣，後備路先播得出，唔會成句靜晒。
  try {
    const primer = new Audio(
      "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=",
    );
    primer.volume = 0;
    void primer.play().catch(() => undefined);
  } catch {
    // 解鎖唔到都照行 WebAudio 路
  }
  try {
    await ctx.resume();
  } catch {
    // 未撳之前一直 suspended；iOS 被打斷（interrupted）都要撳先返嚟
  }
  // iOS webview 有時 resume 完都未真正開聲：喺手勢入面播一格
  // 靜音 buffer，逼佢開返條音訊路，唔好等到回覆到先發現冇聲。
  if ((ctx.state as string) === "running") {
    try {
      const source = ctx.createBufferSource();
      source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      source.connect(ctx.destination);
      source.start();
    } catch {
      // 開唔到都照行，playBuffer 有後備路同逾時保護唔會卡死
    }
  }
  return (ctx.state as string) === "running";
}

export function audioReady(): boolean {
  return context?.state === "running";
}

function bytesOf(base64: string): Uint8Array {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * 將聲音檔（base64）變做 AudioBuffer。自己拆 PCM 行先：
 * iPhone 嘅 decodeAudioData 對 Fish 嘅 WAV（44.1kHz 連
 * fshw/fact chunk）會直接拒絕；拆到就即播。唔係 PCM WAV
 * 先交 decodeAudioData 自己聞格式。
 */
export async function decodeWav(base64: string): Promise<AudioBuffer> {
  const bytes = bytesOf(base64);
  const ctx = graph();
  const pcm = parseWavPcm(ctx, bytes);
  if (pcm) return pcm;
  return ctx.decodeAudioData(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  );
}

/** 自己拆 WAVE PCM（16-bit／8-bit／float32，單或雙聲道）做 AudioBuffer。 */
function parseWavPcm(ctx: AudioContext, bytes: Uint8Array): AudioBuffer | null {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataOffset = -1;
  let dataLength = 0;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunk = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (chunk === "fmt " && size >= 16 && body + 16 <= bytes.length) {
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
      // WAVE_FORMAT_EXTENSIBLE：真正格式喺 SubFormat GUID 頭兩 byte
      if (format === 0xfffe && size >= 40 && body + 26 <= bytes.length) {
        format = view.getUint16(body + 24, true);
      }
    } else if (chunk === "data") {
      dataOffset = body;
      dataLength = Math.min(size, bytes.length - body);
      break;
    }
    if (size > bytes.length) break;
    offset = body + size + (size % 2);
  }
  if (dataOffset < 0 || channels < 1 || channels > 2 || sampleRate < 8000) return null;
  const bytesPerSample = bits / 8;
  if (![1, 2, 4].includes(bytesPerSample)) return null;
  const frames = Math.floor(dataLength / (bytesPerSample * channels));
  if (frames < 1) return null;
  const buffer = ctx.createBuffer(channels, frames, sampleRate);
  for (let channel = 0; channel < channels; channel++) {
    const out = buffer.getChannelData(channel);
    for (let frame = 0; frame < frames; frame++) {
      const at = dataOffset + (frame * channels + channel) * bytesPerSample;
      if (format === 3 && bits === 32) out[frame] = view.getFloat32(at, true);
      else if (bits === 16) out[frame] = view.getInt16(at, true) / 32768;
      else if (bits === 8) out[frame] = ((bytes[at] ?? 128) - 128) / 128;
      else if (bits === 32) out[frame] = view.getInt32(at, true) / 2147483648;
      else return null;
    }
  }
  return buffer;
}

/** 將 buffer 寫返做 16-bit WAV blob，俾 <audio> 後備路播。 */
function wavBlobUrl(buffer: AudioBuffer): string {
  const frames = buffer.length;
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const tag = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + frames * 2, true);
  tag(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, frames * 2, true);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) =>
    buffer.getChannelData(i),
  );
  for (let frame = 0; frame < frames; frame++) {
    let sample = 0;
    for (const channel of channels) sample += channel[frame] ?? 0;
    sample /= Math.max(1, channels.length);
    view.setInt16(44 + frame * 2, Math.max(-1, Math.min(1, sample)) * 32767, true);
  }
  return URL.createObjectURL(new Blob([bytes.buffer as ArrayBuffer], { type: "audio/wav" }));
}

/**
 * 後備播放路：WebAudio 俾系統 suspended／打斷嗰陣，用 <audio>
 * 播同一句。play() 俾人拒絕／出錯就回報失敗，唔會靜靜雞
 * 當播完——聽唔到就要俾上面知，先可以出提示叫界王撳試聽。
 */
function playElement(buffer: AudioBuffer): Promise<boolean> {
  claimPlaybackSession();
  return new Promise((resolve) => {
    const url = wavBlobUrl(buffer);
    const element = new Audio(url);
    currentElement = element;
    currentElementUrl = url;
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      if (currentElement === element) {
        currentElement = null;
        currentElementUrl = null;
        currentElementFinish = null;
      }
      URL.revokeObjectURL(url);
      resolve(ok);
    };
    currentElementFinish = finish;
    // 逾時都未播完：真係行過時間先算播咗，currentTime 冇郁
    // 即係俾系統擋住，唔好當聽到。
    const guard = setTimeout(
      () => finish(element.currentTime > 0.2),
      buffer.duration * 1000 + 2500,
    );
    element.onended = () => finish(true);
    element.onerror = () => finish(false);
    element.play().catch(() => finish(false));
  });
}

/**
 * 播一個 buffer 播到完，或者播到 stopAudio() 為止。
 * WebAudio 開唔到聲（suspended／interrupted，resume 都唔返）
 * 就跌去 <audio> 後備路；兩條都唔得回報 "failed"。
 */
export async function playBuffer(buffer: AudioBuffer): Promise<PlayResult> {
  const ctx = graph();
  stopAudio();
  if (ctx.state !== "running") {
    // 俾 resume 一個短機會；等唔到就用後備路，唔好無限等。
    await Promise.race([
      ctx.resume().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 800)),
    ]);
  }
  if (ctx.state !== "running") {
    return (await playElement(buffer)) ? "element" : "failed";
  }
  return new Promise((resolve) => {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const startedAt = ctx.currentTime;
    // Context 播到一半被打斷嗰陣 onended 永遠唔嚟，成句回覆
    // 會卡死。逾時就停埋個 source 先放行；時間真係行過先算
    // 播咗，冇行過即係冇出過聲，回報 failed 唔標 played。
    const guard = setTimeout(
      () => {
        if (current === source) current = null;
        try {
          source.stop();
        } catch {
          // 已經播完
        }
        resolve(ctx.currentTime - startedAt > 0.2 ? "webaudio" : "failed");
      },
      buffer.duration * 1000 + 2500,
    );
    source.onended = () => {
      clearTimeout(guard);
      if (current === source) current = null;
      resolve("webaudio");
    };
    current = source;
    source.start();
  });
}

export function stopAudio(): void {
  if (current) {
    const source = current;
    current = null;
    try {
      source.stop();
    } catch {
      // 已經播完
    }
  }
  if (currentElement) {
    const element = currentElement;
    const url = currentElementUrl;
    currentElement = null;
    currentElementUrl = null;
    element.pause();
    element.removeAttribute("src");
    if (url) URL.revokeObjectURL(url);
    // 放行等緊嗰句，唔好等 guard 逾時先行下一句。
    currentElementFinish?.(false);
    currentElementFinish = null;
  }
}
