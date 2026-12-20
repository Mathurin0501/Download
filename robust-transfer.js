/**
 * ReliableTransfer — transport de fichiers WebRTC, sans interface visuelle.
 * Compatible avec un RTCDataChannel fiable et ordonné.
 * @license MIT
 * Protocol: RT1| JSON control frames + binary framed chunks.
 */

const PREFIX = 'RT1|'; // Control framing retained; binary protocol v2 (SHA-256).
const MAGIC = 0x52543244; // RT2D
const HEADER_SIZE = 44;
const DEFAULT_CHUNK_SIZE = 16 * 1024 - HEADER_SIZE;
const ACK_INTERVAL = 256 * 1024;
const MAX_BATCH_FILES = 8;
const MAX_BATCH_FILE_BYTES = 4 * 1024 * 1024;
// Back-pressure adaptive: PCs can keep a wider window, phones stay conservative.
const MOBILE_DEVICE = typeof navigator !== 'undefined' &&
  /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
const DEFAULT_WINDOW_SIZE = MOBILE_DEVICE ? 4 * 1024 * 1024 : 12 * 1024 * 1024;
const DEFAULT_MAX_BUFFERED = MOBILE_DEVICE ? 2 * 1024 * 1024 : 6 * 1024 * 1024;
const MEMORY_SINK_LIMIT = MOBILE_DEVICE ? 8 * 1024 * 1024 : 32 * 1024 * 1024;
let opfsCleanupStarted = false;
async function cleanupStaleOPFS(dir) {
  if (opfsCleanupStarted) return;
  opfsCleanupStarted = true;
  try {
    const expiry=Date.now()-48*3600*1000;
    for(let i=localStorage.length-1;i>=0;i--){const key=localStorage.key(i);if(!key?.startsWith('tqrx-partial:')&&!key?.startsWith('tqrx-recv:'))continue;try{const record=JSON.parse(localStorage.getItem(key));if(!record?.at||record.at<expiry)localStorage.removeItem(key);}catch(_){localStorage.removeItem(key);}}
  }catch(_){}
  // The same origin may have another active tab. Only remove files older than 48h.
  try {
    const expiry = Date.now() - 48 * 3600 * 1000;
    for await (const [name, handle] of dir.entries()) {
      if (!/^rt1-[a-zA-Z0-9-]+\.partial$/.test(name) || handle.kind !== 'file') continue;
      try {
        const file = await handle.getFile();
        if (file.lastModified < expiry) await dir.removeEntry(name);
      } catch (_) {}
    }
  } catch (_) {}
}
const TRANSFER_TIMEOUT_MS = 60000;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let n = i;
    for (let j = 0; j < 8; j++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
    t[i] = n >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function safeName(name) {
  return String(name || 'fichier').replace(/[\\/\x00-\x1f\x7f]/g, '_').slice(0, 255) || 'fichier';
}
function transferId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
function chooseChunkSize(pc) {
  // Large chunks when both peers advertise a sufficiently high SCTP limit.
  const limit = pc?.sctp?.maxMessageSize;
  if (typeof limit === 'number' && (limit === 0 || limit >= 262144)) {
    return 64 * 1024 - HEADER_SIZE;
  }
  if (typeof limit === 'number' && limit >= 65536) {
    return 32 * 1024 - HEADER_SIZE;
  }
  return DEFAULT_CHUNK_SIZE; // conservative cross-browser fallback
}
async function frameFor(index, bytes) {
  const out = new Uint8Array(HEADER_SIZE + bytes.byteLength);
  const header = new DataView(out.buffer);
  header.setUint32(0, MAGIC);
  header.setUint32(4, index);
  header.setUint32(8, crc32(bytes));
  out.set(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), 12);
  out.set(bytes, HEADER_SIZE);
  return out;
}
async function decodeFrame(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < HEADER_SIZE) {
    throw new Error('Bloc de données invalide.');
  }
  const view = new DataView(buffer);
  if (view.getUint32(0) !== MAGIC) throw new Error('Protocole binaire non reconnu.');
  if (buffer.byteLength > 65536) throw new Error('Bloc trop volumineux.');
  const bytes = new Uint8Array(buffer, HEADER_SIZE);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (!digest.every((v,i) => v === view.getUint8(12+i))) throw new Error('SHA-256 du bloc invalide.');
  if (crc32(bytes) !== view.getUint32(8)) throw new Error('Intégrité du bloc non vérifiée.');
  return { index: view.getUint32(4), bytes };
}
function storageAvailable() {
  return Boolean(globalThis.navigator?.storage?.getDirectory);
}
// Keep at most one closed, idle worker per receiver between consecutive files.
// No file handle survives release. Never share a worker between active receivers.
class DiskWorkerSlot {
  take() {
    clearTimeout(this.timer);
    const worker = this.idle;
    this.idle = null;
    return worker || new Worker(new URL('./storage-worker.js', import.meta.url), {type:'module'});
  }
  release(worker) {
    worker.onmessage = worker.onerror = null;
    if (this.idle) { worker.terminate(); return; }
    this.idle = worker;
    this.timer = setTimeout(() => { worker.terminate(); this.idle = null; }, 5000);
  }
}
async function createSink(id, preferDisk, size, chunkSize, memoryBudget, slot) {
  const memoryLimit = Math.min(MEMORY_SINK_LIMIT, Math.max(0, memoryBudget));
  const fileName = `rt1-${id}.partial`;
  const key = `tqrx-partial:${id}`;
  if (preferDisk && storageAvailable() && typeof Worker !== 'undefined') {
    let worker;
    try {
      const dir = await navigator.storage.getDirectory();
      void cleanupStaleOPFS(dir);
      let record = null;
      try { record = JSON.parse(localStorage.getItem(key)); } catch (_) {}
      let offset = record?.size === size && record?.chunkSize === chunkSize &&
        Number.isSafeInteger(record.offset) && record.offset >= 0 && record.offset <= size &&
        (record.offset === size || record.offset % chunkSize === 0) ? record.offset : 0;
      const estimate = await navigator.storage.estimate?.();
      if (estimate?.quota != null && estimate?.usage != null && size - offset > estimate.quota - estimate.usage) {
        throw new Error('Espace de stockage insuffisant.');
      }
      worker = slot.take();
      let serial = 0;
      const pending = new Map();
      worker.onmessage = ({data}) => {
        const task = pending.get(data.seq); if (!task) return;
        pending.delete(data.seq); clearTimeout(task.timer);
        if (data.error) task.reject(new Error(data.error)); else task.resolve(data.value);
      };
      worker.onerror = () => { for (const task of pending.values()) { clearTimeout(task.timer); task.reject(new Error('Stockage local indisponible.')); } pending.clear(); };
      const call = (op, args = {}, transfers = []) => new Promise((resolve,reject) => {
        const seq = ++serial;
        const timer = setTimeout(() => { pending.delete(seq); reject(new Error('Délai de stockage dépassé.')); }, 30000);
        pending.set(seq, {resolve,reject,timer});
        worker.postMessage({seq,op,...args}, transfers);
      });
      offset = await call('open',{fileName,offset});
      const handle = await dir.getFileHandle(fileName);
      let flushed = offset;
      const checkpoint = async position => {
        if (flushed === position) return;
        await call('flush');
        flushed = position;
        try { localStorage.setItem(key, JSON.stringify({size,chunkSize,offset:position,at:Date.now()})); } catch (_) {}
      };
      return {
        kind:'opfs', offset, fileName,
        async append(bytes) { const copy = bytes.slice(); await call('write',{buffer:copy.buffer},[copy.buffer]); },
        checkpoint,
        async finish(name,type) {
          await checkpoint(size);
          await call('close');
          const file = new File([await handle.getFile()],name,{type});
          slot.release(worker);
          return file;
        },
        async abort() { try { await call('close'); } catch (_) {} worker.terminate(); try { await dir.removeEntry(fileName); } catch (_) {} try { localStorage.removeItem(key); } catch (_) {} }
      };
    } catch (e) { worker?.terminate(); if (size > memoryLimit) throw new Error('Stockage disque indisponible : ' + e.message); }
  }
  if (size > memoryLimit) throw new Error('Fichier trop volumineux pour la mémoire disponible. Utilisez un navigateur compatible OPFS.');
  const parts = [];
  return { kind:'memory', offset:0, async append(bytes){parts.push(bytes.slice());}, async checkpoint(){},
    async finish(name,type){return new File(parts,name,{type});}, async abort(){parts.length=0;} };
}

/**
 * @param {{onProgress?: Function, onFileReceived?: Function, onError?: Function,
 *          onStatus?: Function, preferDisk?: boolean, chunkSize?: number,
 *          windowBytes?: number, maxBufferedBytes?: number}} options
 *
 * Create one instance per peer. Attach a *reliable and ordered* WebRTC
 * RTCDataChannel created by your existing connection / pairing code.
 * Reattach the same instance to a new DataChannel to retry a partial transfer.
 */
export class ReliableTransfer {
  constructor(options = {}) {
    this.onProgress = options.onProgress || (() => {});
    this.onFileReceived = options.onFileReceived || defaultDownload;
    this.onError = options.onError || console.error;
    this.onStatus = options.onStatus || (() => {});
    this.preferDisk = options.preferDisk !== false;
    this.configuredChunkSize = options.chunkSize || null;
    this.windowBytes = options.windowBytes || DEFAULT_WINDOW_SIZE;
    this.maxBufferedBytes = options.maxBufferedBytes || DEFAULT_MAX_BUFFERED;
    if (!Number.isSafeInteger(this.windowBytes) || this.windowBytes < 524288 ||
        !Number.isSafeInteger(this.maxBufferedBytes) || this.maxBufferedBytes < 65536) {
      throw new RangeError('Limites de transfert invalides.');
    }
    this.channel = null;
    this.sender = null;
    this.receiver = null;
    this.lastOutgoing = null;
    this.receiveQueue = Promise.resolve();
    this.queuedBytes = 0;
    this.validateIncoming = options.validateIncoming || (() => true);
    this.memoryBudget = options.memoryBudget || (() => MEMORY_SINK_LIMIT);
    this.handlers = null;
    this.progressHistory = new Map();
    this.diskWorker = new DiskWorkerSlot();
    this.outgoing = new Map();
    this.waiters = new Set();
  }

  emitProgress(payload) {
    const now = Date.now();
    const prev = this.progressHistory.get(payload.direction);
    if (prev && now - prev.lastShown < 100 && payload.transferred < payload.total) return;
    const speedMbps = prev && now > prev.lastSampled
      ? Math.max(0, (payload.transferred - prev.lastBytes) * 8 / ((now - prev.lastSampled) * 1000))
      : 0;
    this.progressHistory.set(payload.direction, { lastShown: now, lastSampled: now, lastBytes: payload.transferred });
    try { this.onProgress({ ...payload, speedMbps }); } catch (e) { this.reportError(e); }
  }

  attachChannel(channel, peerConnection = null) {
    if (!channel) throw new TypeError('RTCDataChannel requis.');
    if (channel.ordered === false || channel.maxRetransmits != null || channel.maxPacketLifeTime != null) {
      throw new Error('Le canal doit être fiable et ordonné : ordered:true, sans limite de retransmissions.');
    }
    this.detachChannel();
    this.channel = channel;
    this.channel.binaryType = 'arraybuffer';
    const limit = peerConnection?.sctp?.maxMessageSize;
    const preferred = MOBILE_DEVICE ? DEFAULT_CHUNK_SIZE : chooseChunkSize(peerConnection);
    this.chunkSize = Math.min(this.configuredChunkSize || preferred, 65536 - HEADER_SIZE,
      Number.isFinite(limit) && limit > 0 ? limit - HEADER_SIZE : Infinity);
    if (this.chunkSize < 1024) throw new Error('Taille des blocs invalide.');
    channel.bufferedAmountLowThreshold = Math.min(this.maxBufferedBytes / 2, 1024 * 1024);
    const onMessage = e => {
      // Serialize asynchronous disk writes to preserve chunk order and ACK semantics.
      if (typeof e.data === 'string' && !e.data.startsWith(PREFIX)) return;
      const length = typeof e.data === 'string' ? e.data.length * 2 : (e.data.byteLength ?? e.data.size ?? 0);
      if (length > 65536 || this.queuedBytes + length > 16 * 1024 * 1024) { channel.close(); return; }
      this.queuedBytes += length;
      this.receiveQueue = this.receiveQueue.then(() => {
        if (this.channel === channel && channel.readyState === 'open') return this.handleMessage(e.data);
      }).catch(async err => {
        this.reportError(err);
        this.sendControlSafe({ type: 'error', id: this.receiver?.id, message: err.message });
        // A corrupt/incomplete chunk cannot be resumed from a trusted offset.
        // Discard only the current partial file, then let the app reconnect.
        const current = this.receiver;
        if (current && !current.finished && this.channel === channel) {
          this.receiver = null;
          try { await current.sink.abort(); } catch (_) {}
        }
        try { if (channel.readyState === 'open') channel.close(); } catch (_) {}
      }).finally(() => {
        this.queuedBytes -= length;
        // An event can fire before its ACK has been parsed by receiveQueue.
        if (typeof e.data === 'string') for (const wake of this.waiters) wake();
      });
    };
    const onClose = () => this.onStatus({ state: 'disconnected', message: 'Connexion interrompue. Le transfert peut être retenté.' });
    const onError = () => this.onStatus({ state: 'error', message: 'Erreur du canal WebRTC.' });
    channel.addEventListener('message', onMessage);
    channel.addEventListener('close', onClose);
    channel.addEventListener('error', onError);
    this.handlers = { onMessage, onClose, onError };
    this.onStatus({ state: channel.readyState, message: 'Canal de transfert attaché.' });
  }

  detachChannel() {
    if (this.channel && this.handlers) {
      this.channel.removeEventListener('message', this.handlers.onMessage);
      this.channel.removeEventListener('close', this.handlers.onClose);
      this.channel.removeEventListener('error', this.handlers.onError);
    }
    this.channel = null;
    this.handlers = null;
  }

  get isConnected() { return this.channel?.readyState === 'open'; }

  sendControl(payload) {
    if (!this.isConnected) throw new Error('Les deux appareils ne sont pas connectés.');
    this.channel.send(PREFIX + JSON.stringify(payload));
  }
  sendControlSafe(payload) {
    if (this.isConnected) {
      try { this.sendControl(payload); } catch {}
    }
  }
  reportError(err) {
    try { this.onError(err instanceof Error ? err : new Error(String(err))); } catch {}
  }

  async waitFor(predicate, timeout = TRANSFER_TIMEOUT_MS) {
    const started = Date.now();
    for (;;) {
      if (!this.isConnected || (this.sender && this.sender.channel !== this.channel)) throw new Error('Connexion perdue. Reconnectez les appareils et réessayez.');
      if (this.sender?.failed) throw this.sender.failed;
      if (predicate()) return;
      if (Date.now() - Math.max(started, this.sender?.lastAdvance || 0) > timeout) throw new Error('Délai dépassé : la connexion ou le récepteur ne répond plus.');
      const channel = this.channel;
      await new Promise(resolve => {
        const wake = () => { clearTimeout(timer); channel?.removeEventListener('bufferedamountlow',wake); this.waiters.delete(wake); channel?.removeEventListener('close',wake); resolve(); };
        const timer = setTimeout(wake, 100);
        channel?.addEventListener('bufferedamountlow',wake,{once:true});
        this.waiters.add(wake);
        channel?.addEventListener('close',wake,{once:true});
      });
    }
  }

  async sendFile(file, { id = transferId() } = {}) {
    await this.sendFiles([{file, id}]);
    return {id, bytes:file.size};
  }

  // The receiving application explicitly advertises a fresh desktop session.
  // Never speculate on offsets for a retry, an older client or a mobile peer.
  async sendFiles(items, {fast = false} = {}) {
    if (!this.isConnected) throw new Error('Connexion WebRTC non établie.');
    if (this.sender) throw new Error('Un autre envoi est déjà en cours.');
    const run = this.sender = {channel:this.channel, failed:null};
    const chunkSize = this.chunkSize;
    let base = 0;
    try {
      for (let cursor = 0; cursor < items.length;) {
        const batch = [];
        let size = 0;
        // Batch file references, never whole files. The wire window below is
        // shared across every file, including those still awaiting their ACK.
        const canBatch = fast && !MOBILE_DEVICE;
        do {
          const {file, id} = items[cursor];
          if (!(file instanceof Blob)) throw new TypeError('Sélectionnez un fichier File ou Blob.');
          if (batch.length && file.size > MAX_BATCH_FILE_BYTES) break;
          if (this.outgoing.has(id)) throw new Error('Identifiant de fichier en double.');
          const meta = {type:'file', id, name:safeName(file.name), size:file.size,
            mime:String(file.type || 'application/octet-stream'), chunkSize};
          const state = {file, id, meta, base:base+size, accepted:false, acknowledged:0, sentThrough:0, finished:false};
          batch.push(state);
          this.outgoing.set(id,state);
          size += file.size;
          cursor++;
          if (!canBatch || file.size > MAX_BATCH_FILE_BYTES) break;
        } while (cursor < items.length && batch.length < MAX_BATCH_FILES);
        for (const state of batch) {
          const {file, id, meta} = state;
          run.id = id;
          this.lastOutgoing = {file,id};
          this.onStatus({state:'sending', name:meta.name, size:file.size});
          state.fresh = batch.length > 1;
          state.announced = true;
          this.sendControl(meta);
          if (!state.fresh) await this.waitFor(() => state.accepted, 30000);
          const start = state.fresh ? 0 : state.acknowledged;
          const total = Math.ceil(file.size / chunkSize);
          const first = start === file.size ? total : start / chunkSize;
          if (!Number.isInteger(first) || total > 0x100000000) throw Error('Position ou taille non prise en charge.');
          if (!state.fresh) this.sendProgress(state);
          // Bounded contiguous reads amortize File.slice and Web Crypto overhead.
          // Preserve the negotiated frame size and send strictly in index order.
          const width = MOBILE_DEVICE ? 1 : 4;
          for (let i=first; i<total; i+=width) {
            const count = Math.min(width,total-i);
            const bytes = new Uint8Array(await file.slice(i*chunkSize,(i+count)*chunkSize).arrayBuffer());
            const packets = await Promise.all(Array.from({length:count}, (_,j) =>
              frameFor(i+j,bytes.subarray(j*chunkSize,(j+1)*chunkSize))));
            for (let j=0; j<count; j++) {
              const end = Math.min(file.size,(i+j+1)*chunkSize);
              await this.waitFor(() => {
                if (this.channel.bufferedAmount + packets[j].byteLength > this.maxBufferedBytes) return false;
                const inFlight = batch.reduce((sum,s) => sum + s.sentThrough - s.acknowledged, 0);
                return inFlight + end - state.sentThrough <= this.windowBytes;
              });
              state.sentThrough = end;
              this.channel.send(packets[j]);
            }
          }
          // Reliable, ordered delivery + serialized receiver writes guarantee
          // END follows the last chunk. Still require ACK and COMPLETE per file.
          state.ended = true;
          this.sendControl({type:'end',id});
        }
        await this.waitFor(() => batch.every(s => s.finished));
        for (const state of batch) {
          this.onStatus({state:'sent',name:state.meta.name,size:state.file.size});
          this.outgoing.delete(state.id);
        }
        base += size;
      }
    } catch (e) {
      this.reportError(e);
      this.onStatus({state:'send-failed',message:e.message});
      throw e;
    } finally {
      this.outgoing.clear();
      if (this.sender === run) this.sender = null;
    }
  }

  sendProgress(s) {
    this.emitProgress({direction:'send',name:s.meta.name,transferred:s.acknowledged,
      batchOffset:s.base,total:s.meta.size,percent:s.meta.size ? s.acknowledged/s.meta.size*100 : 100});
  }

  /** After reconnecting, resends metadata; the receiver can resume at its last saved block. */
  async retryLastSend() {
    if (!this.lastOutgoing) throw new Error('Aucun transfert précédent à reprendre.');
    return this.sendFile(this.lastOutgoing.file, { id: this.lastOutgoing.id });
  }

  async handleMessage(raw) {
    if (typeof raw === 'string') {
      if (!raw.startsWith(PREFIX)) return; // allow other app messages
      if (raw.length > 16384) throw new Error('Message de contrôle trop volumineux.');
      const msg = JSON.parse(raw.slice(PREFIX.length));
      if (!msg || typeof msg !== 'object') return;
      await this.handleControl(msg);
      return;
    }
    if (raw instanceof Blob) raw = await raw.arrayBuffer();
    if (raw instanceof ArrayBuffer) {
      const parsed = await decodeFrame(raw);
      await this.handleChunk(parsed);
    }
  }

  async handleControl(msg) {
    switch (msg.type) {
      case 'file': {
        const { id, name, size, mime, chunkSize } = msg;
        if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,150}$/.test(id) ||
            typeof name !== 'string' || name.length > 255 || !name || name !== safeName(name) ||
            !Number.isSafeInteger(size) || size < 0 ||
            !Number.isInteger(chunkSize) || chunkSize < 1024 || chunkSize > 65536 - HEADER_SIZE || Math.ceil(size/chunkSize)>0x100000000) {
          throw new Error('Métadonnées de fichier incorrectes.');
        }
        if (this.receiver && this.receiver.id !== id && !this.receiver.finished) {
          this.sendControlSafe({ type: 'error', id, message: 'Un fichier est déjà en cours de réception.' });
          return;
        }
        if (!this.validateIncoming(msg) && (this.receiver?.id !== id || this.receiver.finished)) throw new Error('Fichier non autorisé.');
        if (this.receiver?.id === id) {
          if (this.receiver.size !== size || this.receiver.name !== name) throw new Error('Incompatibilité de reprise.');
          // If the new SCTP limit differs, only restart the incomplete file.
          if (!this.receiver.finished && this.receiver.chunkSize !== chunkSize) {
            await this.receiver.sink.abort();
            this.receiver = null;
          }
        }
        if (this.receiver?.id === id) {
          if (this.receiver.failed) throw this.receiver.failed;
          this.sendControlSafe({ type: 'accept', id, offset: this.receiver.receivedBytes });
          break;
        }
        const sink = await createSink(id, this.preferDisk, size, chunkSize, this.memoryBudget(), this.diskWorker);
        this.receiver = { id, name: safeName(name), size, mime: String(mime || ''), chunkSize,
          sink, receivedBytes: sink.offset, lastAck: sink.offset, nextIndex: Math.ceil(sink.offset / chunkSize), finished: false, failed: null };
        this.onStatus({ state: 'receiving', name: this.receiver.name, size });
        this.sendControlSafe({ type: 'accept', id, offset: sink.offset });
        break;
      }
      case 'accept': {
        const s = this.outgoing.get(msg.id);
        if (!s || !s.announced || s.accepted || s.id !== msg.id || !Number.isSafeInteger(msg.offset) ||
            msg.offset < 0 || msg.offset > s.meta.size) return;
        // Only complete blocks can be resumed (except completed file).
        if (msg.offset !== s.meta.size && msg.offset % s.meta.chunkSize !== 0) {
          this.sender.failed = new Error('Reprise refusée : position non alignée.'); return;
        }
        if (s.fresh && msg.offset !== 0) {
          this.sender.failed = new Error('Une reprise classique est nécessaire.'); return;
        }
        s.acknowledged = msg.offset;
        if (!s.fresh) s.sentThrough = msg.offset;
        s.accepted = true;
        break;
      }
      case 'ack': {
        const s = this.outgoing.get(msg.id);
        if (!s || s.id !== msg.id || !Number.isSafeInteger(msg.offset)) return;
        if (s.accepted && msg.offset >= s.acknowledged && msg.offset <= Math.min(s.meta.size, s.sentThrough ?? s.acknowledged)) {
          // A slow but advancing connection is not a stalled one.
          if (msg.offset > s.acknowledged) this.sender.lastAdvance = Date.now();
          s.acknowledged = msg.offset;
          this.sendProgress(s);
        }
        break;
      }
      case 'end': {
        const r = this.receiver;
        if (!r || r.id !== msg.id) return;
        if (r.finished) { this.sendControlSafe({ type: 'complete', id: r.id }); return; }
        if (r.receivedBytes !== r.size) {
          this.sendControlSafe({ type: 'error', id: r.id, message: `Fichier incomplet (${r.receivedBytes}/${r.size}).` });
          return;
        }
        const file = await r.sink.finish(r.name, r.mime);
        try { await this.onFileReceived(file, { id: r.id, name: r.name, size: r.size, mime: r.mime }); }
        catch (e) { this.sendControlSafe({ type: 'error', id: r.id, message: 'Échec de sauvegarde sur le récepteur.' }); throw e; }
        r.finished = true;
        this.sendControlSafe({ type: 'complete', id: r.id });
        this.onStatus({ state: 'received', name: r.name, size: r.size });
        break;
      }
      case 'complete': {
        const s = this.outgoing.get(msg.id);
        if (s && s.id === msg.id && s.ended && s.accepted && s.acknowledged === s.meta.size) {
          s.finished = true;
          if (!s.meta.size) this.sendProgress(s);
        }
        break;
      }
      case 'error': {
        const s = this.outgoing.get(msg.id);
        if (s && s.id === msg.id) this.sender.failed = new Error(msg.message || 'Erreur sur le récepteur.');
        break;
      }
      case 'cancel': {
        const r = this.receiver;
        if (r && r.id === msg.id && !r.finished) {
          await r.sink.abort(); this.receiver = null;
        }
        const s = this.outgoing.get(msg.id);
        if (s && s.id === msg.id) this.sender.failed = new Error('Transfert annulé.');
        break;
      }
    }
  }

  async handleChunk({ index, bytes }) {
    const r = this.receiver;
    if (!r || r.finished || r.failed) return;
    if (index < r.nextIndex) { // Duplicate already stored after a reconnect
      this.sendControlSafe({ type: 'ack', id: r.id, offset: r.receivedBytes });
      return;
    }
    if (index !== r.nextIndex || bytes.length > r.chunkSize ||
        r.receivedBytes + bytes.byteLength > r.size ||
        (r.receivedBytes + bytes.byteLength < r.size && bytes.byteLength !== r.chunkSize)) {
      throw new Error('Bloc reçu hors ordre ou de taille incorrecte.');
    }
    await r.sink.append(bytes);
    r.receivedBytes += bytes.byteLength;
    r.nextIndex++;
    this.emitProgress({ direction: 'receive', name: r.name, transferred: r.receivedBytes,
      total: r.size, percent: r.size ? 100 * r.receivedBytes / r.size : 100 });
    if (r.receivedBytes - r.lastAck >= ACK_INTERVAL || r.receivedBytes === r.size) {
      await r.sink.checkpoint(r.receivedBytes);
      r.lastAck = r.receivedBytes;
      this.sendControlSafe({ type: 'ack', id: r.id, offset: r.receivedBytes });
    }
  }

  async cancel() {
    const id = this.sender?.id || this.receiver?.id;
    if (id) this.sendControlSafe({ type: 'cancel', id });
    if (this.sender) this.sender.failed = new Error('Envoi annulé.');
    if (this.receiver && !this.receiver.finished) {
      await this.receiver.sink.abort();
      this.receiver = null;
    }
  }
}

/** Default behaviour: download only after the full file has arrived. */
export async function defaultDownload(file) {
  if (typeof document === 'undefined') return;
  const url = URL.createObjectURL(file);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeName(file.name);
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** Example WebRTC configuration for the existing pairing/signaling layer. */
export const recommendedRTCConfig = Object.freeze({
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun2.l.google.com:19302', 'stun:stun3.l.google.com:19302'] },
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:global.stun.twilio.com:3478'] }
  ],
  iceTransportPolicy: 'all',
  iceCandidatePoolSize: 6
});

/** If your signaling method transmits SDP only once, wait for ICE gathering. */
export async function waitForIceGathering(pc, timeoutMs = 12000) {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === 'complete') finish(); };
    pc.addEventListener('icegatheringstatechange', check);
    const timer = setTimeout(finish, timeoutMs);
    check();
  });
}

/** Diagnostic sans exposition des adresses IP : utile pour Wi-Fi / Ethernet. */
export async function diagnoseConnection(pc) {
  const summary = {
    connectionState: pc?.connectionState || 'unknown',
    iceConnectionState: pc?.iceConnectionState || 'unknown',
    iceGatheringState: pc?.iceGatheringState || 'unknown',
    route: 'unknown'
  };
  if (!pc?.getStats) return summary;
  const stats = await pc.getStats();
  let pair = null;
  stats.forEach(report => {
    if (report.type === 'transport' && report.selectedCandidatePairId) {
      pair = stats.get(report.selectedCandidatePairId);
    }
  });
  if (!pair) stats.forEach(report => {
    if (report.type === 'candidate-pair' && (report.selected || (report.nominated && report.state === 'succeeded'))) pair = report;
  });
  if (pair) {
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    summary.localCandidateType = local?.candidateType || 'unknown';
    summary.remoteCandidateType = remote?.candidateType || 'unknown';
    summary.route = [local, remote].some(c => c?.candidateType === 'relay') ? 'relay' : 'direct';
    if (Number.isFinite(pair.currentRoundTripTime)) summary.rttMs = Math.round(pair.currentRoundTripTime * 1000);
    if (Number.isFinite(pair.availableOutgoingBitrate)) summary.estimatedOutgoingMbps = +(pair.availableOutgoingBitrate / 1e6).toFixed(2);
  }
  return summary;
}
