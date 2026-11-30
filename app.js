// Gemini TTS のプリビルド音声30種（Google 公式の特性表記つき）
const VOICES = [
  ["Kore", "しっかりした声（Firm）"],
  ["Puck", "明るく元気（Upbeat）"],
  ["Charon", "落ち着いた案内役（Informative）"],
  ["Zephyr", "明るい（Bright）"],
  ["Fenrir", "興奮気味（Excitable）"],
  ["Leda", "若々しい（Youthful）"],
  ["Orus", "しっかりした声（Firm）"],
  ["Aoede", "爽やか（Breezy）"],
  ["Callirrhoe", "穏やか（Easy-going）"],
  ["Autonoe", "明るい（Bright）"],
  ["Enceladus", "息まじり（Breathy）"],
  ["Iapetus", "クリア（Clear）"],
  ["Umbriel", "穏やか（Easy-going）"],
  ["Algieba", "滑らか（Smooth）"],
  ["Despina", "滑らか（Smooth）"],
  ["Erinome", "クリア（Clear）"],
  ["Algenib", "渋い（Gravelly）"],
  ["Rasalgethi", "案内役（Informative）"],
  ["Laomedeia", "明るく元気（Upbeat）"],
  ["Alnilam", "しっかりした声（Firm）"],
  ["Schedar", "均一な（Even）"],
  ["Gacrux", "成熟した（Mature）"],
  ["Pulcherrima", "前に出る（Forward）"],
  ["Achird", "親しみやすい（Friendly）"],
  ["Zubenelgenubi", "カジュアル（Casual）"],
  ["Vindemiatrix", "優しい（Gentle）"],
  ["Sadachbia", "活発（Lively）"],
  ["Sadaltager", "博識な（Knowledgeable）"],
  ["Sulafat", "温かい（Warm）"],
  ["Achernar", "柔らかい（Soft）"],
];

const STYLE_PRESETS = [
  "落ち着いた低めの声で、ゆっくり",
  "明るく元気に",
  "ささやくように小声で",
  "ニュースキャスターのように正確に",
  "興奮気味に早口で",
  "優しく語りかけるように",
  "真剣なトーンで",
];

const element = (id) => document.getElementById(id);
const voiceSelect = element("voice");
for (const [name, desc] of VOICES) {
  const option = document.createElement("option");
  option.value = name;
  option.textContent = `${name} — ${desc}`;
  voiceSelect.appendChild(option);
}

const chips = element("chips");
for (const preset of STYLE_PRESETS) {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "chip";
  chip.textContent = preset;
  chip.addEventListener("click", () => { element("style").value = preset; });
  chips.appendChild(chip);
}

const textArea = element("text");
const updateCount = () => { element("char-count").textContent = textArea.value.length; };
textArea.addEventListener("input", updateCount);
updateCount();

// --- Voice Replication -------------------------------------------------

// Float32 サンプル列を 24kHz モノラル 16bit WAV にして base64 で返す
function encodeWavBase64(samples) {
  const wav = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(wav);
  const writeText = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24000, true);
  view.setUint32(28, 48000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s * 0x7fff, true);
  }
  const bytes = new Uint8Array(wav);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBlob(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: "audio/wav" });
}

// AudioBuffer を 24kHz モノラルにリサンプルして Float32 サンプル列を返す
async function resampleTo24k(buffer) {
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(buffer.duration * 24000)), 24000);
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}

// どんな形式の音声ファイルでも、24kHz モノラル 16bit WAV に変換して base64 で返す
async function fileToWavBase64(file) {
  const buffer = await file.arrayBuffer();
  const decodeCtx = new AudioContext();
  const decoded = await decodeCtx.decodeAudioData(buffer);
  decodeCtx.close();
  return encodeWavBase64(await resampleTo24k(decoded));
}

function pickVoiceId(data) {
  return data?.id || data?.voice?.id || data?.replicated_voice?.id || data?.name || "";
}

// マイク録音（参照音声・同意音声の両スロット共通）
// MediaRecorder のコーデック差異で decode に失敗しないよう、
// Web Audio で生サンプルを直接録って WAV 化する。
const recordedWavB64 = { source: null, consent: null };

function setupRecorder(slot) {
  const button = element(`rep-${slot}-rec`);
  const state = element(`rep-${slot}-rec-state`);
  const preview = element(`rep-${slot}-preview`);
  let session = null;
  let timer = null;
  let startedAt = 0;

  async function stopRecording() {
    if (!session) return;
    const current = session;
    session = null;
    clearInterval(timer);
    current.processor.disconnect();
    current.source.disconnect();
    current.stream.getTracks().forEach((track) => track.stop());
    const sampleRate = current.ctx.sampleRate;
    await current.ctx.close();
    const total = current.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const chunk of current.chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const buffer = new AudioBuffer({ length: total, sampleRate });
    buffer.copyToChannel(merged, 0);
    let samples = await resampleTo24k(buffer);
    const seconds = (samples.length / 24000).toFixed(1);
    let note = "";
    if (slot === "source" && samples.length > 24000 * 30) {
      samples = samples.slice(0, 24000 * 30);
      note = "（30秒を超えたので先頭30秒に切りました）";
    }
    const base64 = encodeWavBase64(samples);
    recordedWavB64[slot] = base64;
    state.textContent = `録音できました（${seconds}秒）。このまま使えます${note}`;
    preview.src = URL.createObjectURL(base64ToBlob(base64));
    preview.hidden = false;
    button.textContent = "● もう一度録音する";
  }

  button.addEventListener("click", async () => {
    if (session) {
      await stopRecording();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const chunks = [];
      processor.onaudioprocess = (event) => {
        chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
      };
      source.connect(processor);
      processor.connect(ctx.destination);
      session = { stream, ctx, source, processor, chunks };
      startedAt = Date.now();
      button.textContent = "■ 録音を止める";
      state.textContent = "録音中… 0.0秒";
      timer = setInterval(() => {
        state.textContent = `録音中… ${((Date.now() - startedAt) / 1000).toFixed(1)}秒`;
      }, 100);
    } catch (error) {
      state.textContent = `マイクを使えませんでした：${error.message}（localhost で開いているか確認してください）`;
    }
  });
}
setupRecorder("source");
setupRecorder("consent");

element("rep-run").addEventListener("click", async () => {
  const status = element("rep-status");
  const sourceFile = element("rep-source").files[0];
  const consentFile = element("rep-consent").files[0];
  if (!recordedWavB64.source && !sourceFile) {
    status.textContent = "参照音声を録音するか、ファイルを選んでください。";
    return;
  }
  if (!recordedWavB64.consent && !consentFile) {
    status.textContent = "同意音声を録音するか、ファイルを選んでください。";
    return;
  }
  const button = element("rep-run");
  button.disabled = true;
  try {
    status.textContent = "音声を変換しています…";
    const [sourceB64, consentB64] = await Promise.all([
      recordedWavB64.source || fileToWavBase64(sourceFile),
      recordedWavB64.consent || fileToWavBase64(consentFile),
    ]);
    status.textContent = "複製を作成しています…（少し時間がかかります）";
    const response = await fetch("/api/voices/replicate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        display_name: element("rep-name").value.trim(),
        source_wav_b64: sourceB64,
        consent_wav_b64: consentB64,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    const voiceId = pickVoiceId(data);
    if (!voiceId) throw new Error(`声IDが返ってきませんでした：${JSON.stringify(data).slice(0, 300)}`);
    element("rep-voice-id").textContent = voiceId;
    element("rep-result").hidden = false;
    status.textContent = "作成できました。下のボタンで声IDをセットすれば、その声で読み上げられます。";
  } catch (error) {
    status.textContent = `失敗しました：${error.message}`;
  } finally {
    button.disabled = false;
  }
});

element("rep-apply").addEventListener("click", () => {
  element("voice-id").value = element("rep-voice-id").textContent;
  window.scrollTo({ top: 0, behavior: "smooth" });
});

element("rep-list").addEventListener("click", async () => {
  const list = element("rep-voices");
  list.innerHTML = "";
  try {
    const response = await fetch("/api/voices");
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    const voices = data.voices || data.items || [];
    if (!voices.length) {
      list.innerHTML = "<li>（まだありません）</li>";
      return;
    }
    const typeLabels = { replicated: "複製", prompted: "デザイン", prebuilt: "プリビルド" };
    for (const voice of voices) {
      const id = pickVoiceId(voice);
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      const typeLabel = typeLabels[voice.type] || voice.type || "";
      button.textContent = `${voice.display_name || voice.displayName || "(名前なし)"}${typeLabel ? `［${typeLabel}］` : ""} — ${id}`;
      button.addEventListener("click", () => {
        element("voice-id").value = id;
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
      item.appendChild(button);
      list.appendChild(item);
    }
  } catch (error) {
    list.innerHTML = `<li>読み込みに失敗しました：${error.message}</li>`;
  }
});

// --- 共通：合成呼び出し・テキスト分割・WAV結合 ------------------------------

// /api/tts を1回呼んで WAV Blob を返す
async function fetchTts(text, voice, voiceId, model, style) {
  const response = await fetch("/api/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice, voice_id: voiceId, model, style }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${response.status}`);
  }
  return await response.blob();
}

// 長文を文境界（。！？改行）で上限字数以内の塊に分ける
function splitText(text, limit = 400) {
  if (text.length <= limit) return [text];
  const sentences = text.match(/[^。！？\n]+[。！？\n]?/g) || [text];
  const chunks = [];
  let current = "";
  for (let sentence of sentences) {
    while (sentence.length > limit) {
      if (current) { chunks.push(current); current = ""; }
      chunks.push(sentence.slice(0, limit));
      sentence = sentence.slice(limit);
    }
    if (current && (current + sentence).length > limit) {
      chunks.push(current);
      current = sentence;
    } else {
      current += sentence;
    }
  }
  if (current.trim()) chunks.push(current);
  return chunks.map((chunk) => chunk.trim()).filter(Boolean);
}

// 複数の WAV Blob をデコードしてサンプル連結し、1本の WAV Blob にする
async function concatWavBlobs(blobs) {
  if (blobs.length === 1) return blobs[0];
  const ctx = new AudioContext();
  const parts = [];
  let total = 0;
  for (const blob of blobs) {
    const buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
    const samples = await resampleTo24k(buffer);
    parts.push(samples);
    total += samples.length;
  }
  ctx.close();
  const merged = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return base64ToBlob(encodeWavBase64(merged));
}

// segments: [{text, voice, voiceId}] を順に合成して1本に結合する。
// onProgress(done, total) で進捗を知らせる。
async function synthesizeSegments(segments, model, style, onProgress) {
  const blobs = [];
  for (let i = 0; i < segments.length; i++) {
    onProgress(i, segments.length);
    const seg = segments[i];
    blobs.push(await fetchTts(seg.text, seg.voice, seg.voiceId, model, style));
  }
  onProgress(segments.length, segments.length);
  return await concatWavBlobs(blobs);
}

// --- 演出タグ ---------------------------------------------------------------

function insertAtCursor(textarea, tag) {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  textarea.value = textarea.value.slice(0, start) + tag + textarea.value.slice(end);
  textarea.focus();
  textarea.selectionStart = textarea.selectionEnd = start + tag.length;
  textarea.dispatchEvent(new Event("input"));
}
// Google 公式プロンプティングガイドの推奨タグ全種（カテゴリ別）。
// [タグ, 日本語ラベル, （任意）従来からある要素ID]
const TAG_GROUPS = [
  ["間", [
    ["<short pause>", "短い間", "tag-pause"],
    ["<long pause>", "長い間"],
  ]],
  ["息", [
    ["<breath>", "息"],
    ["<heavy breath>", "荒い息"],
    ["<exhales>", "息を吐く"],
    ["<pant>", "息切れ"],
    ["<phew>", "ほっと"],
    ["<pff>", "ふっと吹く"],
  ]],
  ["笑い", [
    ["<laugh>", "笑う"],
    ["<laughter>", "笑い声"],
    ["<chuckle>", "くすくす笑う"],
    ["<chuckles>", "くすくす笑い"],
    ["<giggle>", "きゃっきゃ笑う"],
    ["<snicker>", "忍び笑い"],
    ["<cackle>", "高笑い"],
  ]],
  ["反応", [
    ["<sigh>", "ため息", "tag-sigh"],
    ["<sighs>", "ため息（複数）"],
    ["<gasp>", "息をのむ"],
    ["<groan>", "うめく"],
    ["<tsk>", "舌打ち"],
    ["<snort>", "鼻を鳴らす"],
    ["<argh>", "あーっ"],
    ["<grr>", "うーっ"],
    ["<growl>", "うなる"],
    ["<grunt>", "唸る"],
    ["<hiss>", "シューッ"],
  ]],
  ["声", [
    ["<whispers>", "ささやく"],
    ["<whispering>", "ささやき声"],
    ["<shout>", "叫ぶ"],
    ["<scream>", "悲鳴"],
    ["<shriek>", "甲高い悲鳴"],
    ["<cheer>", "歓声"],
  ]],
  ["体", [
    ["<cough>", "咳"],
    ["<sneeze>", "くしゃみ"],
    ["<yawn>", "あくび"],
    ["<throat-clearing>", "咳払い"],
  ]],
  ["悲しみ", [
    ["<cry>", "泣く"],
    ["<sob>", "すすり泣く"],
    ["<whimper>", "くんくん泣く"],
    ["<moan>", "うめき"],
  ]],
];
const tagGroups = element("tag-groups");
for (const [category, tags] of TAG_GROUPS) {
  const group = document.createElement("div");
  group.className = "tag-group";
  const cat = document.createElement("span");
  cat.className = "tag-cat";
  cat.textContent = category;
  group.appendChild(cat);
  const row = document.createElement("div");
  row.className = "tag-row";
  for (const [tag, label, id] of tags) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mini-btn";
    if (id) button.id = id;
    button.textContent = `${tag}（${label}）`;
    button.addEventListener("click", () => insertAtCursor(textArea, tag));
    row.appendChild(button);
  }
  group.appendChild(row);
  tagGroups.appendChild(group);
}

// --- 読み辞書 ---------------------------------------------------------------

const DICT_KEY = "tts-reading-dict";
const DICT_ON_KEY = "tts-reading-dict-enabled";
let dictEntries = [];
try { dictEntries = JSON.parse(localStorage.getItem(DICT_KEY) || "[]"); } catch { dictEntries = []; }
if (!Array.isArray(dictEntries)) dictEntries = [];
element("dict-enabled").checked = localStorage.getItem(DICT_ON_KEY) !== "0";
element("dict-enabled").addEventListener("change", () => {
  localStorage.setItem(DICT_ON_KEY, element("dict-enabled").checked ? "1" : "0");
});

function saveDict() { localStorage.setItem(DICT_KEY, JSON.stringify(dictEntries)); }

function renderDict() {
  const box = element("dict-list");
  box.innerHTML = "";
  if (!dictEntries.length) {
    box.innerHTML = '<p class="hint" style="text-align:left">（まだ登録がありません）</p>';
    return;
  }
  for (const entry of dictEntries) {
    const row = document.createElement("div");
    row.className = "list-item";
    const label = document.createElement("span");
    label.textContent = `${entry.from} → ${entry.to}`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "mini-btn";
    del.textContent = "削除";
    del.addEventListener("click", () => {
      dictEntries = dictEntries.filter((d) => !(d.from === entry.from && d.to === entry.to));
      saveDict();
      renderDict();
    });
    row.append(label, del);
    box.appendChild(row);
  }
}
renderDict();

element("dict-add").addEventListener("click", () => {
  const from = element("dict-from").value.trim();
  const to = element("dict-to").value.trim();
  if (!from || !to) return;
  dictEntries = dictEntries.filter((d) => d.from !== from);
  dictEntries.push({ from, to });
  saveDict();
  renderDict();
  element("dict-from").value = "";
  element("dict-to").value = "";
});

// 辞書が有効なときだけ、長い語から優先して置換する
function applyDict(text) {
  if (!element("dict-enabled").checked) return text;
  const sorted = [...dictEntries].filter((d) => d.from).sort((a, b) => b.from.length - a.from.length);
  let out = text;
  for (const entry of sorted) out = out.split(entry.from).join(entry.to);
  return out;
}

// --- 生成履歴（IndexedDB） ---------------------------------------------------

const HIST_DB = "gemini-tts-playground";
const HIST_STORE = "history";
const HIST_MAX = 50;

function histOpen() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(HIST_DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(HIST_STORE, { keyPath: "id", autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function histAll() {
  const db = await histOpen();
  return new Promise((resolve, reject) => {
    const request = db.transaction(HIST_STORE).objectStore(HIST_STORE).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}

async function histAdd(entry) {
  try {
    const db = await histOpen();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(HIST_STORE, "readwrite");
      tx.objectStore(HIST_STORE).add(entry);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    // 上限を超えた分は古い順に消す
    const all = await histAll();
    if (all.length > HIST_MAX) {
      const sorted = [...all].sort((a, b) => a.id - b.id);
      const db2 = await histOpen();
      const tx = db2.transaction(HIST_STORE, "readwrite");
      const store = tx.objectStore(HIST_STORE);
      for (const item of sorted.slice(0, all.length - HIST_MAX)) store.delete(item.id);
    }
  } catch {
    // 履歴の保存に失敗しても生成自体は成功扱いにする
  }
  renderHistory();
}

async function histDelete(id) {
  const db = await histOpen();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(HIST_STORE, "readwrite");
    tx.objectStore(HIST_STORE).delete(id);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  renderHistory();
}

async function renderHistory() {
  const box = element("hist-list");
  let items = [];
  try {
    items = (await histAll()).sort((a, b) => b.id - a.id);
  } catch (error) {
    box.innerHTML = `<p class="hint" style="text-align:left">履歴を読めませんでした：${error.message}</p>`;
    return;
  }
  box.innerHTML = "";
  if (!items.length) {
    box.innerHTML = '<p class="hint" style="text-align:left">（まだ履歴がありません）</p>';
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "list-item";
    const meta = document.createElement("div");
    meta.className = "meta";
    const when = new Date(item.ts).toLocaleString("ja-JP");
    meta.textContent = `${when}／${item.voiceLabel || item.voice || ""}／${item.model || ""}`;
    const head = document.createElement("div");
    head.textContent = (item.text || "").slice(0, 60);
    const ops = document.createElement("div");
    ops.className = "ops";
    const url = URL.createObjectURL(item.blob);
    const play = document.createElement("button");
    play.type = "button";
    play.className = "mini-btn";
    play.textContent = "再生";
    play.addEventListener("click", () => {
      let audio = row.querySelector("audio");
      if (!audio) {
        audio = document.createElement("audio");
        audio.controls = true;
        audio.src = url;
        row.appendChild(audio);
      }
      audio.play().catch(() => {});
    });
    const dl = document.createElement("a");
    dl.className = "mini-btn";
    dl.href = url;
    dl.download = "gemini-tts-history.wav";
    dl.textContent = "ダウンロード";
    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "mini-btn";
    restore.textContent = "条件を復元";
    restore.addEventListener("click", () => {
      if (item.mode === "dialogue") {
        element("dlg-text").value = item.text || "";
      } else {
        textArea.value = item.text || "";
        updateCount();
      }
      if (item.voice) voiceSelect.value = item.voice;
      element("voice-id").value = item.voiceId || "";
      if (item.model) element("model").value = item.model;
      if (item.style != null) element("style").value = item.style;
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
    const del = document.createElement("button");
    del.type = "button";
    del.className = "mini-btn";
    del.textContent = "削除";
    del.addEventListener("click", () => histDelete(item.id));
    ops.append(play, dl, restore, del);
    row.append(meta, head, ops);
    box.appendChild(row);
  }
}
element("hist-refresh").addEventListener("click", renderHistory);
renderHistory();

// --- 読み上げ ------------------------------------------------------------

let currentUrl = null;
element("run").addEventListener("click", async () => {
  const run = element("run");
  const status = element("status");
  const player = element("player");
  const download = element("download");
  const rawText = textArea.value;
  if (!rawText.trim()) {
    status.textContent = "テキストが空です。";
    return;
  }
  run.disabled = true;
  const startedAt = performance.now();
  try {
    const text = applyDict(rawText);
    const voice = voiceSelect.value;
    const voiceId = element("voice-id").value.trim();
    const model = element("model").value;
    const style = element("style").value.trim();
    const chunks = splitText(text);
    const segments = chunks.map((chunk) => ({ text: chunk, voice, voiceId }));
    const blob = await synthesizeSegments(segments, model, style, (done, total) => {
      status.textContent = total > 1 ? `生成中…（${done}/${total}）` : "生成中…";
    });
    if (currentUrl) URL.revokeObjectURL(currentUrl);
    currentUrl = URL.createObjectURL(blob);
    player.src = currentUrl;
    player.hidden = false;
    download.href = currentUrl;
    download.hidden = false;
    const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
    status.textContent = `生成できました（${seconds}秒）。再生してみてください。`;
    player.play().catch(() => {});
    await histAdd({
      ts: Date.now(), mode: "single", text: rawText,
      voice, voiceId, model, style,
      voiceLabel: voiceId || voice, blob,
    });
    loadUsage();
  } catch (error) {
    status.textContent = `失敗しました：${error.message}`;
  } finally {
    run.disabled = false;
  }
});

// --- 対話モード --------------------------------------------------------------

for (const selectId of ["dlg-voice-a", "dlg-voice-b"]) {
  const select = element(selectId);
  for (const [name, desc] of VOICES) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = `${name} — ${desc}`;
    select.appendChild(option);
  }
}
element("dlg-voice-b").value = "Puck";

// 台本を行ごとに解析する。記号のない行は直前の話者の続き。
function parseScript(script) {
  const turns = [];
  for (const rawLine of script.split(/\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([ABＡＢ])\s*[：:]\s*(.*)$/);
    if (match) {
      const speaker = (match[1] === "A" || match[1] === "Ａ") ? "A" : "B";
      turns.push({ speaker, text: match[2] });
    } else if (turns.length) {
      turns[turns.length - 1].text += "\n" + line;
    } else {
      turns.push({ speaker: "A", text: line });
    }
  }
  return turns.filter((turn) => turn.text.trim());
}

let dlgUrl = null;
element("dlg-run").addEventListener("click", async () => {
  const button = element("dlg-run");
  const status = element("dlg-status");
  const player = element("dlg-player");
  const download = element("dlg-download");
  const script = element("dlg-text").value;
  const turns = parseScript(script);
  if (!turns.length) {
    status.textContent = "台本が空です。";
    return;
  }
  button.disabled = true;
  try {
    const model = element("model").value;
    const style = element("style").value.trim();
    const voiceFor = {
      A: { voice: element("dlg-voice-a").value, voiceId: element("dlg-id-a").value.trim() },
      B: { voice: element("dlg-voice-b").value, voiceId: element("dlg-id-b").value.trim() },
    };
    const segments = [];
    for (const turn of turns) {
      const v = voiceFor[turn.speaker];
      for (const chunk of splitText(applyDict(turn.text))) {
        segments.push({ text: chunk, voice: v.voice, voiceId: v.voiceId });
      }
    }
    const blob = await synthesizeSegments(segments, model, style, (done, total) => {
      status.textContent = `生成中…（${done}/${total}）`;
    });
    if (dlgUrl) URL.revokeObjectURL(dlgUrl);
    dlgUrl = URL.createObjectURL(blob);
    player.src = dlgUrl;
    player.hidden = false;
    download.href = dlgUrl;
    download.hidden = false;
    status.textContent = "生成できました。再生してみてください。";
    player.play().catch(() => {});
    await histAdd({
      ts: Date.now(), mode: "dialogue", text: script,
      voice: "", voiceId: "", model, style,
      voiceLabel: `対話 A:${voiceFor.A.voiceId || voiceFor.A.voice} B:${voiceFor.B.voiceId || voiceFor.B.voice}`,
      blob,
    });
    loadUsage();
  } catch (error) {
    status.textContent = `失敗しました：${error.message}`;
  } finally {
    button.disabled = false;
  }
});

// --- 声のデザイン --------------------------------------------------------------

element("des-run").addEventListener("click", async () => {
  const button = element("des-run");
  const status = element("des-status");
  const description = element("des-desc").value.trim();
  if (!description) {
    status.textContent = "声の説明文を入力してください。";
    return;
  }
  button.disabled = true;
  status.textContent = "声を作成しています…（少し時間がかかります）";
  try {
    const response = await fetch("/api/voices/design", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        display_name: element("des-name").value.trim(),
        description,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    const voiceId = pickVoiceId(data);
    if (!voiceId) throw new Error(`声IDが返ってきませんでした：${JSON.stringify(data).slice(0, 300)}`);
    element("des-voice-id").textContent = voiceId;
    const sample = data.sample_audio || data.sampleAudio;
    const player = element("des-sample");
    if (sample && sample.data) {
      player.src = URL.createObjectURL(base64ToBlob(sample.data));
      player.hidden = false;
    } else {
      player.hidden = true;
    }
    element("des-result").hidden = false;
    status.textContent = "作成できました。サンプルを聞いて、よければ声IDをセットしてください。";
    loadUsage();
  } catch (error) {
    status.textContent = `失敗しました：${error.message}`;
  } finally {
    button.disabled = false;
  }
});

element("des-apply").addEventListener("click", () => {
  element("voice-id").value = element("des-voice-id").textContent;
  window.scrollTo({ top: 0, behavior: "smooth" });
});

// --- 拡張ボイスライブラリ --------------------------------------------------------

let libraryVoices = [];

function renderLibrary() {
  const box = element("lib-list");
  const query = element("lib-search").value.trim().toLowerCase();
  const filtered = query
    ? libraryVoices.filter((v) => [v.id, v.display_name, v.accent, v.persona, v.gender, v.description]
        .some((field) => (field || "").toLowerCase().includes(query)))
    : libraryVoices;
  box.innerHTML = "";
  if (!filtered.length) {
    box.innerHTML = '<p class="hint" style="text-align:left">（該当する声がありません）</p>';
    return;
  }
  for (const voice of filtered.slice(0, 200)) {
    const row = document.createElement("div");
    row.className = "list-item";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mini-btn";
    button.textContent = "声IDにセット";
    button.addEventListener("click", () => {
      element("voice-id").value = voice.id;
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
    const label = document.createElement("span");
    const bits = [voice.accent, voice.gender, voice.pitch, voice.persona].filter(Boolean).join(" / ");
    label.textContent = `${voice.display_name || voice.id}（${voice.id}）${bits ? " — " + bits : ""}`;
    row.append(label, button);
    box.appendChild(row);
  }
  if (filtered.length > 200) {
    const note = document.createElement("p");
    note.className = "hint";
    note.style.textAlign = "left";
    note.textContent = `（${filtered.length}件中、先頭200件だけ表示しています。キーワードで絞ってください）`;
    box.appendChild(note);
  }
}
element("lib-search").addEventListener("input", renderLibrary);

element("lib-load").addEventListener("click", async () => {
  const button = element("lib-load");
  const status = element("lib-status");
  button.disabled = true;
  status.textContent = "読み込み中…（初回は全件取得のため少し時間がかかります）";
  try {
    const lang = element("lib-lang").value;
    const response = await fetch(`/api/library?lang=${encodeURIComponent(lang)}`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    libraryVoices = data.voices || [];
    renderLibrary();
    status.textContent = `${libraryVoices.length}件の声を読み込みました。`;
  } catch (error) {
    status.textContent = `失敗しました：${error.message}`;
  } finally {
    button.disabled = false;
  }
});

// --- 読み上げ原稿（声の複製用） -------------------------------------------------

const REP_SCRIPTS = [
  "はじめまして。私の声を聞いてくれて、ありがとうございます。普段は学校で働いていて、生徒たちと過ごす毎日がとても楽しいです。好きな食べ物はカレーとラーメンで、休みの日はよく散歩に出かけます。あなたは、どんな毎日を過ごしていますか？これからも、元気な声をたくさんの人に届けられますように。どうぞよろしくお願いします。",
  "今日はいい天気ですね。窓を開けると、気持ちのいい風が入ってきます。春は桜、夏は海、秋は紅葉、冬は雪と、日本には四季折々の楽しみがあります。あなたは、どの季節が一番好きですか？私はやっぱり、食べ物がおいしい秋が大好きです。季節の変わり目は体調を崩しやすいので、みなさん気をつけてくださいね。明日も晴れるといいですね。",
  "食べることは、毎日の大きな楽しみです。朝はパンとコーヒー、昼は温かいごはん、夜は家族と一緒に鍋を囲むこともあります。甘いものも大好きで、特にプリンとチョコレートには目がありません。おいしいものを食べると、自然と笑顔になりますよね。あなたは、最後の晩餐に何を食べたいですか？私は迷わず、母の作った肉じゃがを選びます。",
  "旅行に出かけると、新しい発見がたくさんあります。電車に揺られて知らない町を歩いたり、地元の人に道を聞いたりするのも楽しいものです。写真を撮るのも好きで、美しい景色や珍しい建物を見ると、ついシャッターを切ってしまいます。次は、どんな場所へ行ってみたいですか？私は温泉でのんびり過ごす旅がしたいです。旅の思い出は、ずっと心に残ります。",
  "音楽は、私の生活に欠かせないものです。朝は明るい曲で目を覚まし、仕事の帰り道には静かなピアノの曲を聞きます。歌うことも好きで、車の中ではつい大きな声で歌ってしまいます。あなたは、どんな音楽を聞きますか？おすすめの曲があったら、ぜひ教えてください。音楽の力は、本当にすごいと思います。一緒に音楽の話で盛り上がりましょう。",
  "うちでは、クリーム色のダックスフンドを二匹飼っています。散歩が大好きで、リードを見ると大はしゃぎします。普段はのんびり寝ていることが多いけれど、ごはんの時間になると目を輝かせて駆け寄ってきます。動物と暮らすと、毎日が笑顔でいっぱいになります。ペットは大切な家族の一員です。あなたは、どんな動物が好きですか？私は犬も猫も大好きです。",
  "本を読むと、知らない世界へ旅ができます。小説で感動して涙を流したり、実用書で新しい知識を得たり、本には不思議な力があります。最近は、寝る前に三十分だけ読書をする習慣ができました。あなたは、どんな本を読みますか？おすすめの一冊があったら、ぜひ教えてください。学ぶことは、何歳になっても楽しいものです。今日も素敵な一日になりますように。",
];

const repScriptEl = element("rep-script");
let repScriptIndex = (() => {
  const now = new Date();
  const start = new Date(now.getFullYear(), 0, 0);
  const dayOfYear = Math.floor((now - start) / 86400000);
  return dayOfYear % REP_SCRIPTS.length;
})();
function showRepScript() {
  repScriptEl.textContent = REP_SCRIPTS[repScriptIndex];
}
element("rep-script-next").addEventListener("click", () => {
  let next = repScriptIndex;
  while (next === repScriptIndex) next = Math.floor(Math.random() * REP_SCRIPTS.length);
  repScriptIndex = next;
  showRepScript();
});
element("rep-script-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(REP_SCRIPTS[repScriptIndex]);
  } catch (error) {
    /* クリップボードが使えない環境では何もしない */
  }
});
showRepScript();
