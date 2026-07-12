// ==================== Telsiz - Gerçek Zamanlı (WebRTC) İstemci Mantığı ====================

const joinScreen = document.getElementById('join-screen');
const talkScreen = document.getElementById('talk-screen');

const inputName = document.getElementById('input-name');
const inputChannel = document.getElementById('input-channel');
const inputServer = document.getElementById('input-server');
const btnJoin = document.getElementById('btn-join');
const joinError = document.getElementById('join-error');

const labelChannel = document.getElementById('label-channel');
const labelStatus = document.getElementById('label-status');
const btnLeave = document.getElementById('btn-leave');
const membersList = document.getElementById('members-list');

const btnPtt = document.getElementById('btn-ptt');
const pttLabel = document.getElementById('ptt-label');
const hintText = document.getElementById('hint-text');

// STUN sunucusu: WebRTC'nin NAT arkasındaki telefonları bulmasına yardım eder.
// Ücretsiz genel Google STUN sunucusu.
const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

let ws = null;
let myId = null;
let myName = '';
let myChannel = '';

let localStream = null;
let isRecording = false; // PTT basılı mı
let channelBusy = false; // başkası konuşurken true

// id -> { name, speaking, pc: RTCPeerConnection, audioEl: HTMLAudioElement }
const peers = new Map();

// ---- Daha önce girilenleri hatırla ----
inputName.value = localStorage.getItem('telsiz_name') || '';
inputChannel.value = localStorage.getItem('telsiz_channel') || '';
inputServer.value = localStorage.getItem('telsiz_server') || '';

// iOS'ta ilk kullanıcı etkileşiminde ses oynatmayı "kilitten çıkarmak" için
let audioUnlocked = false;
function unlockAudioPlayback() {
  if (audioUnlocked) return;
  audioUnlocked = true;
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === 'suspended') ctx.resume();
}

btnJoin.addEventListener('click', () => {
  unlockAudioPlayback();

  const name = inputName.value.trim();
  const channel = inputChannel.value.trim();
  const serverUrl = inputServer.value.trim();

  if (!name || !channel || !serverUrl) {
    joinError.textContent = 'Lütfen tüm alanları doldur.';
    return;
  }
  if (!serverUrl.startsWith('ws://') && !serverUrl.startsWith('wss://')) {
    joinError.textContent = 'Sunucu adresi ws:// veya wss:// ile başlamalı.';
    return;
  }

  localStorage.setItem('telsiz_name', name);
  localStorage.setItem('telsiz_channel', channel);
  localStorage.setItem('telsiz_server', serverUrl);

  joinError.textContent = '';
  myName = name;
  myChannel = channel;
  startJoinFlow(serverUrl);
});

btnLeave.addEventListener('click', () => {
  leaveChannel();
  talkScreen.classList.add('hidden');
  joinScreen.classList.remove('hidden');
});

async function startJoinFlow(serverUrl) {
  labelStatus.textContent = 'Mikrofon izni isteniyor…';
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    joinError.textContent = 'Mikrofon izni verilmedi. Ayarlardan izin ver.';
    return;
  }
  // Başlangıçta mikrofon kapalı (susturulmuş) - sadece PTT basılınca açılacak
  localStream.getAudioTracks().forEach((t) => (t.enabled = false));

  connect(serverUrl);
}

function connect(serverUrl) {
  labelStatus.textContent = 'Bağlanıyor…';
  ws = new WebSocket(serverUrl);

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'join', channel: myChannel, userName: myName }));
  };

  ws.onclose = () => {
    labelStatus.textContent = 'Bağlantı kesildi';
    setPttEnabled(false);
  };

  ws.onerror = () => {
    joinError.textContent = 'Sunucuya bağlanılamadı. Adresi kontrol et.';
  };

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    handleControlMessage(msg);
  };
}

function handleControlMessage(msg) {
  switch (msg.type) {
    case 'joined': {
      myId = msg.id;
      joinScreen.classList.add('hidden');
      talkScreen.classList.remove('hidden');
      labelChannel.textContent = '# ' + myChannel;
      labelStatus.textContent = 'Bağlandı';
      setPttEnabled(true);
      renderMembers();

      // Kanalda zaten olan herkese BEN bağlantı kuracağım (offer gönderen taraf benim)
      (msg.existingMembers || []).forEach((m) => {
        addPeer(m.id, m.userName, true);
      });
      break;
    }

    case 'peer-joined': {
      // Yeni biri katıldı; o bana offer gönderecek, ben bekliyorum (initiator değilim)
      addPeer(msg.id, msg.userName, false);
      renderMembers();
      break;
    }

    case 'peer-left': {
      removePeer(msg.id);
      renderMembers();
      break;
    }

    case 'signal': {
      handleSignal(msg.from, msg.data);
      break;
    }

    case 'speaking-started': {
      if (peers.has(msg.id)) peers.get(msg.id).speaking = true;
      if (msg.id !== myId) {
        channelBusy = true;
        setPttEnabled(false);
        labelStatus.textContent = msg.userName + ' konuşuyor…';
        btnPtt.classList.add('receiving');
      }
      renderMembers();
      break;
    }

    case 'speaking-stopped': {
      if (peers.has(msg.id)) peers.get(msg.id).speaking = false;
      if (msg.id !== myId) {
        channelBusy = false;
        setPttEnabled(true);
        labelStatus.textContent = 'Bağlandı';
        btnPtt.classList.remove('receiving');
      }
      renderMembers();
      break;
    }

    case 'channel-busy': {
      hintText.textContent = msg.by + ' konuşurken sen konuşamazsın.';
      forceStopRecording();
      break;
    }

    case 'ptt-granted':
      break;

    default:
      break;
  }
}

// ==================== WebRTC Bağlantı Kurulumu ====================

function createPeerConnection(peerId) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  // Kendi mikrofon parçamızı bu bağlantıya ekle (henüz kapalı/susturulmuş halde)
  if (localStream) {
    localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
  }

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      sendSignal(peerId, { kind: 'ice', candidate: event.candidate });
    }
  };

  pc.ontrack = (event) => {
    const audioEl = new Audio();
    audioEl.autoplay = true;
    audioEl.srcObject = event.streams[0];
    audioEl.play().catch(() => {});
    const peer = peers.get(peerId);
    if (peer) peer.audioEl = audioEl;
  };

  pc.onconnectionstatechange = () => {
    if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
      // Bağlantı koptuysa üye listesinden UI amaçlı bilgi güncellenebilir
    }
  };

  return pc;
}

function addPeer(peerId, userName, isInitiator) {
  if (peers.has(peerId)) return;
  const pc = createPeerConnection(peerId);
  peers.set(peerId, { name: userName, speaking: false, pc, audioEl: null });

  if (isInitiator) {
    pc.onnegotiationneeded = async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendSignal(peerId, { kind: 'offer', sdp: pc.localDescription });
      } catch (e) {
        console.error('Offer oluşturulamadı', e);
      }
    };
  }
}

function removePeer(peerId) {
  const peer = peers.get(peerId);
  if (!peer) return;
  if (peer.pc) peer.pc.close();
  if (peer.audioEl) {
    peer.audioEl.pause();
    peer.audioEl.srcObject = null;
  }
  peers.delete(peerId);
}

async function handleSignal(fromId, data) {
  let peer = peers.get(fromId);
  if (!peer) {
    // Henüz tanımadığımız biri offer gönderdi (yarış durumu) - peer oluştur
    addPeer(fromId, 'Bilinmeyen', false);
    peer = peers.get(fromId);
  }
  const pc = peer.pc;

  if (data.kind === 'offer') {
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendSignal(fromId, { kind: 'answer', sdp: pc.localDescription });
  } else if (data.kind === 'answer') {
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
  } else if (data.kind === 'ice') {
    try {
      await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
    } catch (e) {
      // Bazen bağlantı henüz hazır değilken gelen adaylar göz ardı edilebilir
    }
  }
}

function sendSignal(toId, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'signal', to: toId, data }));
  }
}

function leaveChannel() {
  if (ws) {
    ws.close();
    ws = null;
  }
  peers.forEach((_, id) => removePeer(id));
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
}

// ==================== Üye Listesi UI ====================

function renderMembers() {
  membersList.innerHTML = '';
  const meChip = document.createElement('div');
  meChip.className = 'member-chip' + (isRecording ? ' speaking' : '');
  meChip.textContent = myName + ' (sen)';
  membersList.appendChild(meChip);

  peers.forEach((info) => {
    const chip = document.createElement('div');
    chip.className = 'member-chip' + (info.speaking ? ' speaking' : '');
    chip.textContent = info.name;
    membersList.appendChild(chip);
  });
}

function setPttEnabled(enabled) {
  if (enabled) {
    btnPtt.classList.remove('disabled');
  } else {
    btnPtt.classList.add('disabled');
  }
}

// ==================== PTT (Bas-Konuş) Mantığı ====================
// Mikrofon parçası bağlantıya baştan eklenmiş durumda (bağlantı zaten hazır ve canlı),
// PTT'ye basınca sadece track.enabled = true yapılıyor -> SIFIR gecikmeyle ses akmaya başlıyor.
// Bu, "kaydet-bitince-gönder" yönteminden farklı olarak gerçek zamanlı çalışmasını sağlıyor.

function startRecording() {
  if (!localStream || isRecording || channelBusy || !ws || ws.readyState !== WebSocket.OPEN) return;

  ws.send(JSON.stringify({ type: 'ptt-start' }));

  isRecording = true;
  localStream.getAudioTracks().forEach((t) => (t.enabled = true));

  btnPtt.classList.add('recording');
  pttLabel.innerHTML = 'KONUŞUYORSUN…';
  hintText.textContent = 'Bıraktığında mikrofon kapanır.';
  renderMembers();
}

function stopRecording() {
  if (!isRecording) return;
  isRecording = false;
  if (localStream) {
    localStream.getAudioTracks().forEach((t) => (t.enabled = false));
  }
  btnPtt.classList.remove('recording');
  pttLabel.innerHTML = 'BASILI TUT<br/>KONUŞ';
  hintText.textContent = 'Konuşmak için düğmeye basılı tut.';
  renderMembers();

  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'ptt-stop' }));
  }
}

// Sunucu "channel-busy" derse mikrofonu sessizce kapat (izin verilmedi)
function forceStopRecording() {
  if (!isRecording) return;
  isRecording = false;
  if (localStream) {
    localStream.getAudioTracks().forEach((t) => (t.enabled = false));
  }
  btnPtt.classList.remove('recording');
  pttLabel.innerHTML = 'BASILI TUT<br/>KONUŞ';
  renderMembers();
}

// ==================== PTT Düğmesi Etkileşimi ====================

function onPressStart(e) {
  e.preventDefault();
  if (btnPtt.classList.contains('disabled')) return;
  startRecording();
}

function onPressEnd(e) {
  e.preventDefault();
  stopRecording();
}

btnPtt.addEventListener('touchstart', onPressStart, { passive: false });
btnPtt.addEventListener('touchend', onPressEnd, { passive: false });
btnPtt.addEventListener('touchcancel', onPressEnd, { passive: false });
btnPtt.addEventListener('mousedown', onPressStart);
btnPtt.addEventListener('mouseup', onPressEnd);
btnPtt.addEventListener('mouseleave', () => {
  if (isRecording) stopRecording();
});

// ==================== Service Worker Kaydı (PWA) ====================
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('service-worker.js').catch(() => {});
  });
}
