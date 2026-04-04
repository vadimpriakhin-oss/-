const joinForm = document.querySelector('#join-form');
const messageForm = document.querySelector('#message-form');
const nicknameForm = document.querySelector('#nickname-form');
const profileForm = document.querySelector('#profile-form');
const chatLayout = document.querySelector('#chat-layout');
const joinError = document.querySelector('#join-error');
const messageError = document.querySelector('#message-error');
const nicknameError = document.querySelector('#nickname-error');
const profileError = document.querySelector('#profile-error');
const phoneInput = document.querySelector('#phone');
const nameInput = document.querySelector('#name');
const nicknameInput = document.querySelector('#nickname-input');
const profileNameInput = document.querySelector('#profile-name');
const profileBioInput = document.querySelector('#profile-bio');
const profileAvatarInput = document.querySelector('#profile-avatar');
const profileAvatarPreview = document.querySelector('#profile-avatar-preview');
const messageInput = document.querySelector('#message-input');
const mediaInput = document.querySelector('#media-input');
const mediaPreview = document.querySelector('#media-preview');
const clearMediaButton = document.querySelector('#clear-media');
const messagesNode = document.querySelector('#messages');
const usersListNode = document.querySelector('#users-list');
const onlineCountNode = document.querySelector('#online-count');
const selfNameNode = document.querySelector('#self-name');
const scrollToBottomButton = document.querySelector('#scroll-to-bottom');
const installButton = document.querySelector('#install-app');
const installHint = document.querySelector('#install-hint');
const appConfig = window.APP_CONFIG || {};

let socket;
let selfUser = null;
let maxUsers = 20;
let deferredInstallPrompt = null;
let pendingNicknameChange = false;
let pendingProfileChange = false;
let isAuthInProgress = false;
let selectedMediaPayload = null;
let selectedProfileAvatarDataUrl = '';
const displayModeMedia = window.matchMedia('(display-mode: standalone)');
const savedProfile = getSavedProfile();

function getSavedProfile() {
  try {
    return JSON.parse(window.localStorage.getItem('family-chat-profile') || '{}');
  } catch {
    return {};
  }
}

function saveProfile(profile) {
  try {
    window.localStorage.setItem('family-chat-profile', JSON.stringify(profile));
  } catch {
    /* Ignore storage quota errors to avoid breaking chat flow. */
  }
}

function getReadMarkerStorageKey(phone) {
  return `family-chat-last-read:${phone || ''}`;
}

function getLastReadAt(phone) {
  if (!phone) {
    return '';
  }

  return String(window.localStorage.getItem(getReadMarkerStorageKey(phone)) || '');
}

function setLastReadAt(phone, createdAt) {
  if (!phone || !createdAt) {
    return;
  }

  window.localStorage.setItem(getReadMarkerStorageKey(phone), createdAt);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Не удалось прочитать файл.'));
    reader.onload = () => resolve(String(reader.result || ''));
    reader.readAsDataURL(file);
  });
}

function buildPhoneNumber() {
  return String(phoneInput.value || '').trim();
}

function getDeviceLabel() {
  const userAgent = navigator.userAgent || '';

  if (/iPhone/i.test(userAgent)) {
    return 'iPhone';
  }

  if (/iPad/i.test(userAgent)) {
    return 'iPad';
  }

  if (/Android/i.test(userAgent)) {
    return 'Android';
  }

  if (/Macintosh|Mac OS X/i.test(userAgent)) {
    return 'Mac';
  }

  if (/Windows/i.test(userAgent)) {
    return 'Windows';
  }

  return 'Web';
}

function setStandaloneMode() {
  const standalone = displayModeMedia.matches || window.navigator.standalone;
  document.body.classList.toggle('standalone-mode', Boolean(standalone));
}

function setPlatformMode() {
  const userAgent = navigator.userAgent || '';
  document.body.classList.toggle('android-mode', /Android/i.test(userAgent));
}

function updateInstallUi() {
  const canInstall = Boolean(deferredInstallPrompt);
  installButton.classList.toggle('hidden', !canInstall);

  if (displayModeMedia.matches || window.navigator.standalone) {
    installHint.textContent = 'Приложение уже открыто в отдельном режиме.';
    installButton.classList.add('hidden');
    return;
  }

  installHint.textContent = canInstall
    ? 'Нажмите кнопку, чтобы установить чат как приложение на устройство.'
    : 'На iPhone откройте меню Поделиться и выберите «На экран Домой». На Android появится кнопка установки.';
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    return;
  }

  try {
    await navigator.serviceWorker.register('/sw.js');
  } catch (error) {
    console.error('Не удалось зарегистрировать service worker:', error);
  }
}

function escapeHtml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatTime(value) {
  return new Date(value).toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function isMessagesNearBottom() {
  const threshold = 28;
  return messagesNode.scrollHeight - messagesNode.scrollTop - messagesNode.clientHeight <= threshold;
}

function updateScrollToBottomButton() {
  if (!scrollToBottomButton) {
    return;
  }

  const shouldShow = !isMessagesNearBottom() && chatLayout && !chatLayout.classList.contains('hidden');
  scrollToBottomButton.classList.toggle('hidden', !shouldShow);
}

function scrollMessagesToBottom() {
  messagesNode.scrollTo({ top: messagesNode.scrollHeight, behavior: 'smooth' });
  updateScrollToBottomButton();
}

function renderUsers(users) {
  usersListNode.innerHTML = users
    .map(
      (user) => `
        <li>
          <span class="user-name">${escapeHtml(user.name)}${user.deviceLabel ? ` ${escapeHtml(user.deviceLabel)}` : ''}</span>
          <span class="user-meta">${escapeHtml(user.phoneMasked || '')}</span>
        </li>
      `,
    )
    .join('');
  onlineCountNode.textContent = `${users.length} / ${maxUsers}`;
}

function renderMessageMedia(media) {
  if (!media || !media.dataUrl) {
    return '';
  }

  if (media.kind === 'video') {
    return `
      <div class="message-media">
        <video controls preload="metadata" src="${media.dataUrl}"></video>
      </div>
    `;
  }

  return `
    <div class="message-media">
      <img src="${media.dataUrl}" alt="Вложенное изображение" loading="lazy" />
    </div>
  `;
}

function renderMessage(message, options = {}) {
  const shouldStickToBottom = isMessagesNearBottom();
  const isMine = selfUser && message.authorId === selfUser.id;
  const classes = ['message'];

  if (message.type === 'system') {
    classes.push('system');
  } else if (isMine) {
    classes.push('mine');
  }

  const header =
    message.type === 'system'
      ? ''
      : `
        <div class="message-header">
          <span class="message-author">${escapeHtml(message.authorName)}</span>
          <span class="message-time">${formatTime(message.createdAt)}</span>
        </div>
      `;

  const text = message.text ? `<div class="message-text">${escapeHtml(message.text)}</div>` : '';
  const media = message.type === 'system' ? '' : renderMessageMedia(message.media);

  messagesNode.insertAdjacentHTML(
    'beforeend',
    `<article class="${classes.join(' ')}" data-created-at="${escapeHtml(message.createdAt || '')}">${header}${text}${media}</article>`,
  );

  if (options.skipAutoScroll) {
    updateScrollToBottomButton();
    return;
  }

  if (shouldStickToBottom) {
    scrollMessagesToBottom();
  } else {
    updateScrollToBottomButton();
  }
}

function scrollToUnreadOrBottom(history, phone) {
  const lastReadAt = getLastReadAt(phone);
  const unreadMessage = lastReadAt
    ? history.find((message) => message.type !== 'system' && message.createdAt > lastReadAt)
    : null;

  if (!unreadMessage) {
    messagesNode.scrollTop = messagesNode.scrollHeight;
    updateScrollToBottomButton();
    return;
  }

  const target = messagesNode.querySelector(`[data-created-at="${CSS.escape(unreadMessage.createdAt)}"]`);
  if (!target) {
    messagesNode.scrollTop = messagesNode.scrollHeight;
    updateScrollToBottomButton();
    return;
  }

  target.scrollIntoView({ block: 'start', behavior: 'auto' });
  updateScrollToBottomButton();
}

function updateReadMarkerIfNeeded() {
  if (!selfUser || !selfUser.phone) {
    return;
  }

  if (!isMessagesNearBottom()) {
    return;
  }

  const items = messagesNode.querySelectorAll('[data-created-at]');
  const latestItem = items[items.length - 1];
  if (!latestItem) {
    return;
  }

  const createdAt = latestItem.getAttribute('data-created-at');
  if (createdAt) {
    setLastReadAt(selfUser.phone, createdAt);
  }
}

function renderHistory(history, phone) {
  messagesNode.innerHTML = '';
  history.forEach((message) => renderMessage(message, { skipAutoScroll: true }));
  scrollToUnreadOrBottom(history, phone);
  updateReadMarkerIfNeeded();
}

function setError(node, text) {
  node.textContent = text;
}

function applyProfileToUi(profile) {
  if (!profile) {
    return;
  }

  if (profileNameInput) {
    profileNameInput.value = profile.name || '';
  }

  if (profileBioInput) {
    profileBioInput.value = profile.bio || '';
  }

  selectedProfileAvatarDataUrl = profile.avatarDataUrl || '';
  if (profileAvatarPreview) {
    if (selectedProfileAvatarDataUrl) {
      profileAvatarPreview.innerHTML = `<img src="${selectedProfileAvatarDataUrl}" alt="Текущий аватар" />`;
      profileAvatarPreview.classList.remove('hidden');
    } else {
      profileAvatarPreview.innerHTML = '';
      profileAvatarPreview.classList.add('hidden');
    }
  }
}

function renderPendingMediaPreview() {
  if (!mediaPreview) {
    return;
  }

  if (!selectedMediaPayload) {
    mediaPreview.innerHTML = '';
    mediaPreview.classList.add('hidden');
    return;
  }

  if (selectedMediaPayload.kind === 'video') {
    mediaPreview.innerHTML = `<video controls preload="metadata" src="${selectedMediaPayload.dataUrl}"></video>`;
  } else {
    mediaPreview.innerHTML = `<img src="${selectedMediaPayload.dataUrl}" alt="Предпросмотр вложения" />`;
  }

  mediaPreview.classList.remove('hidden');
}

function clearPendingMedia() {
  selectedMediaPayload = null;
  if (mediaInput) {
    mediaInput.value = '';
  }
  renderPendingMediaPreview();
}

function getWebSocketUrl() {
  if (appConfig.wsBaseUrl) {
    return appConfig.wsBaseUrl;
  }

  if (appConfig.apiBaseUrl) {
    const url = new URL(appConfig.apiBaseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.toString().replace(/\/$/, '');
  }

  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
}

function connect(name, phone, authAction) {
  if (isAuthInProgress) {
    return;
  }

  isAuthInProgress = true;
  socket = new WebSocket(getWebSocketUrl());

  socket.addEventListener('open', () => {
    socket.send(JSON.stringify({
      type: 'join',
      name,
      phone,
      authAction,
      deviceLabel: getDeviceLabel(),
    }));
  });

  socket.addEventListener('message', (event) => {
    const payload = JSON.parse(event.data);

    if (payload.type === 'error') {
      if (pendingNicknameChange) {
        setError(nicknameError, payload.message);
        pendingNicknameChange = false;
      } else if (pendingProfileChange) {
        setError(profileError, payload.message);
        pendingProfileChange = false;
      } else if (!selfUser) {
        setError(joinError, payload.message);
        isAuthInProgress = false;
      } else {
        setError(messageError, payload.message);
      }
      return;
    }

    if (payload.type === 'ready') {
      selfUser = payload.self;
      maxUsers = payload.maxUsers;
      selfNameNode.textContent = selfUser.name;
      if (nicknameInput) {
        nicknameInput.value = selfUser.name;
      }

      const nextProfile = {
        name: payload.registration?.name || selfUser.name,
        phone: payload.registration?.phone || buildPhoneNumber(),
        bio: payload.registration?.bio || '',
        avatarDataUrl: payload.registration?.avatarDataUrl || '',
      };

      applyProfileToUi(nextProfile);
      isAuthInProgress = false;
      saveProfile(nextProfile);
      joinForm.classList.add('hidden');
      chatLayout.classList.remove('hidden');
      renderUsers(payload.users);
      renderHistory(payload.messages, nextProfile.phone);
      messageInput.focus();
      return;
    }

    if (payload.type === 'users') {
      renderUsers(payload.users);
      return;
    }

    if (payload.type === 'profile-updated') {
      selfUser = payload.self;
      selfNameNode.textContent = selfUser.name;
      if (nicknameInput) {
        nicknameInput.value = selfUser.name;
      }

      const nextProfile = {
        name: payload.registration?.name || selfUser.name,
        phone: payload.registration?.phone || buildPhoneNumber(),
        bio: payload.registration?.bio || '',
        avatarDataUrl: payload.registration?.avatarDataUrl || '',
      };

      applyProfileToUi(nextProfile);
      saveProfile(nextProfile);
      if (nicknameError) {
        setError(nicknameError, '');
      }
      if (profileError) {
        setError(profileError, '');
      }
      pendingNicknameChange = false;
      pendingProfileChange = false;
      return;
    }

    if (payload.type === 'message') {
      renderMessage(payload.message);
      updateReadMarkerIfNeeded();
    }
  });

  socket.addEventListener('close', () => {
    if (!selfUser) {
      isAuthInProgress = false;
    }

    if (selfUser) {
      setError(messageError, 'Соединение закрыто. Обновите страницу, чтобы войти снова.');
      const submitButton = messageForm.querySelector('button[type="submit"]');
      if (submitButton) {
        submitButton.disabled = true;
      }
      messageInput.disabled = true;
    }
  });
}

function tryAutoLogin() {
  if (!savedProfile.phone) {
    return;
  }

  setError(joinError, '');
  connect(savedProfile.name || '', savedProfile.phone, 'login');
}

joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  setError(joinError, '');

  const authAction = event.submitter?.value || 'login';
  const fullPhone = buildPhoneNumber();
  const trimmedName = nameInput.value.trim();
  const phoneDigits = fullPhone.replace(/\D/g, '');

  if (phoneDigits.length < 7) {
    setError(joinError, 'Введите номер телефона.');
    return;
  }

  if (authAction === 'register' && !trimmedName) {
    setError(joinError, 'Для регистрации укажите имя.');
    return;
  }

  connect(trimmedName, fullPhone, authAction);
});

messageForm.addEventListener('submit', (event) => {
  event.preventDefault();
  setError(messageError, '');

  const text = messageInput.value.trim();
  if (!text && !selectedMediaPayload) {
    setError(messageError, 'Введите сообщение или добавьте файл.');
    return;
  }

  socket.send(JSON.stringify({
    type: 'message',
    text,
    media: selectedMediaPayload,
  }));

  messageInput.value = '';
  clearPendingMedia();
  messageInput.focus();
});

if (nicknameForm && nicknameInput) {
  nicknameForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (nicknameError) {
      setError(nicknameError, '');
    }

    if (!selfUser || !socket || socket.readyState !== WebSocket.OPEN) {
      if (nicknameError) {
        setError(nicknameError, 'Сначала войдите в чат.');
      }
      return;
    }

    const newName = nicknameInput.value.trim();
    if (!newName) {
      if (nicknameError) {
        setError(nicknameError, 'Введите новый никнейм.');
      }
      return;
    }

    if (newName === selfUser.name) {
      if (nicknameError) {
        setError(nicknameError, 'Это уже ваш текущий никнейм.');
      }
      return;
    }

    pendingNicknameChange = true;
    socket.send(JSON.stringify({ type: 'rename', name: newName }));
  });
}

if (profileAvatarInput) {
  profileAvatarInput.addEventListener('change', async () => {
    if (!profileAvatarInput.files || !profileAvatarInput.files[0]) {
      return;
    }

    const file = profileAvatarInput.files[0];
    try {
      selectedProfileAvatarDataUrl = await readFileAsDataUrl(file);
      if (profileAvatarPreview) {
        profileAvatarPreview.innerHTML = `<img src="${selectedProfileAvatarDataUrl}" alt="Предпросмотр аватара" />`;
        profileAvatarPreview.classList.remove('hidden');
      }
      if (profileError) {
        setError(profileError, '');
      }
    } catch {
      if (profileError) {
        setError(profileError, 'Не удалось прочитать файл аватара.');
      }
    }
  });
}

if (profileForm) {
  profileForm.addEventListener('submit', (event) => {
    event.preventDefault();

    if (profileError) {
      setError(profileError, '');
    }

    if (!selfUser || !socket || socket.readyState !== WebSocket.OPEN) {
      if (profileError) {
        setError(profileError, 'Сначала войдите в чат.');
      }
      return;
    }

    const profileName = String(profileNameInput?.value || '').trim();
    const profileBio = String(profileBioInput?.value || '').trim();

    if (!profileName) {
      if (profileError) {
        setError(profileError, 'Укажите имя профиля.');
      }
      return;
    }

    pendingProfileChange = true;
    socket.send(JSON.stringify({
      type: 'update-profile',
      profile: {
        name: profileName,
        bio: profileBio,
        avatarDataUrl: selectedProfileAvatarDataUrl,
      },
    }));
  });
}

if (mediaInput) {
  mediaInput.addEventListener('change', async () => {
    if (!mediaInput.files || !mediaInput.files[0]) {
      clearPendingMedia();
      return;
    }

    const file = mediaInput.files[0];
    const kind = file.type.startsWith('video/') ? 'video' : 'image';

    try {
      const dataUrl = await readFileAsDataUrl(file);
      selectedMediaPayload = {
        kind,
        fileName: file.name,
        mimeType: file.type,
        dataUrl,
      };
      renderPendingMediaPreview();
      setError(messageError, '');
    } catch {
      setError(messageError, 'Не удалось прочитать файл.');
      clearPendingMedia();
    }
  });
}

if (clearMediaButton) {
  clearMediaButton.addEventListener('click', () => {
    clearPendingMedia();
  });
}

messagesNode.addEventListener('scroll', () => {
  updateScrollToBottomButton();
  updateReadMarkerIfNeeded();
});

if (scrollToBottomButton) {
  scrollToBottomButton.addEventListener('click', () => {
    scrollMessagesToBottom();
  });
}

messageInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    messageForm.requestSubmit();
  }
});

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  updateInstallUi();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  setStandaloneMode();
  updateInstallUi();
});

installButton.addEventListener('click', async () => {
  if (!deferredInstallPrompt) {
    return;
  }

  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  updateInstallUi();
});

if (typeof displayModeMedia.addEventListener === 'function') {
  displayModeMedia.addEventListener('change', () => {
    setStandaloneMode();
    updateInstallUi();
  });
} else if (typeof displayModeMedia.addListener === 'function') {
  displayModeMedia.addListener(() => {
    setStandaloneMode();
    updateInstallUi();
  });
}

setStandaloneMode();
setPlatformMode();
updateInstallUi();
registerServiceWorker();

window.addEventListener('beforeunload', () => {
  updateReadMarkerIfNeeded();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    updateReadMarkerIfNeeded();
  }
});

if (savedProfile.phone) {
  phoneInput.value = savedProfile.phone;
}

if (savedProfile.name) {
  nameInput.value = savedProfile.name;
}

tryAutoLogin();