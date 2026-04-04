const fs = require('fs');
const http = require('http');
const path = require('path');

const express = require('express');
const { WebSocket, WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_USERS = 20;
const MAX_MESSAGE_LENGTH = 500;
const MAX_PROFILE_BIO_LENGTH = 200;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const REGISTRATIONS_PATH = path.join(__dirname, 'data', 'registrations.json');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

let nextUserId = 1;
const clients = new Map();
const messages = [];
const registrations = loadRegistrations();

function ensureRegistrationsFile() {
  const dirPath = path.dirname(REGISTRATIONS_PATH);
  fs.mkdirSync(dirPath, { recursive: true });

  if (!fs.existsSync(REGISTRATIONS_PATH)) {
    fs.writeFileSync(REGISTRATIONS_PATH, '[]\n', 'utf8');
  }
}

function loadRegistrations() {
  ensureRegistrationsFile();

  try {
    const content = fs.readFileSync(REGISTRATIONS_PATH, 'utf8');
    const data = JSON.parse(content);
    return Array.isArray(data)
      ? data
          .map(sanitizeRegistration)
          .filter((registration) => registration && registration.phone && registration.name)
      : [];
  } catch {
    return [];
  }
}

function saveRegistrations() {
  fs.writeFileSync(REGISTRATIONS_PATH, `${JSON.stringify(registrations, null, 2)}\n`, 'utf8');
}

function sanitizeText(value, maxLength) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function normalizePhone(value) {
  const raw = String(value || '').normalize('NFKC').trim();
  const compactRaw = raw.replace(/\s+/g, '');
  const normalizedRaw = compactRaw.startsWith('00') ? `+${compactRaw.slice(2)}` : compactRaw;
  const hasPlus = normalizedRaw.startsWith('+');
  const digits = normalizedRaw.replace(/\D/g, '');

  if (digits.length < 7 || digits.length > 15) {
    return '';
  }

  return `${hasPlus ? '+' : ''}${digits}`;
}

function getAuthAction(value) {
  return value === 'register' ? 'register' : 'login';
}

function renameRegistration(phone, name) {
  const existingRegistration = getRegistrationByPhone(phone);
  if (!existingRegistration) {
    return null;
  }

  existingRegistration.name = name;
  existingRegistration.updatedAt = new Date().toISOString();
  saveRegistrations();
  return existingRegistration;
}

function updateRegistrationProfile(phone, profile) {
  const existingRegistration = getRegistrationByPhone(phone);
  if (!existingRegistration) {
    return null;
  }

  const nextName = sanitizeText(profile.name, 24);
  const nextBio = sanitizeText(profile.bio, MAX_PROFILE_BIO_LENGTH);
  const nextAvatarDataUrl = sanitizeDataUrl(profile.avatarDataUrl, ['image/'], MAX_AVATAR_BYTES);

  if (!nextName) {
    return { error: 'Укажите имя профиля.' };
  }

  existingRegistration.name = nextName;
  existingRegistration.bio = nextBio;
  existingRegistration.avatarDataUrl = nextAvatarDataUrl;
  existingRegistration.updatedAt = new Date().toISOString();
  saveRegistrations();
  return { registration: existingRegistration };
}

function getRegistrationByPhone(phone) {
  return registrations.find((registration) => registration.phone === phone);
}

function upsertRegistration(phone, name) {
  const existingRegistration = getRegistrationByPhone(phone);

  if (existingRegistration) {
    existingRegistration.name = name;
    existingRegistration.bio = sanitizeText(existingRegistration.bio, MAX_PROFILE_BIO_LENGTH);
    existingRegistration.avatarDataUrl = sanitizeDataUrl(existingRegistration.avatarDataUrl, ['image/'], MAX_AVATAR_BYTES);
    existingRegistration.updatedAt = new Date().toISOString();
    saveRegistrations();
    return existingRegistration;
  }

  const registration = {
    phone,
    name,
    bio: '',
    avatarDataUrl: '',
    registeredAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  registrations.push(registration);
  saveRegistrations();
  return registration;
}

function estimateDataUrlBytes(dataUrl) {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex === -1) {
    return 0;
  }

  const base64Payload = dataUrl.slice(commaIndex + 1);
  const padding = base64Payload.endsWith('==') ? 2 : base64Payload.endsWith('=') ? 1 : 0;
  return Math.floor((base64Payload.length * 3) / 4) - padding;
}

function sanitizeDataUrl(value, allowedMimePrefixes, maxBytes) {
  const candidate = String(value || '').trim();
  if (!candidate.startsWith('data:') || !candidate.includes(';base64,')) {
    return '';
  }

  const mimePart = candidate.slice(5, candidate.indexOf(';')).toLowerCase();
  if (!allowedMimePrefixes.some((prefix) => mimePart.startsWith(prefix))) {
    return '';
  }

  const sizeBytes = estimateDataUrlBytes(candidate);
  if (sizeBytes <= 0 || sizeBytes > maxBytes) {
    return '';
  }

  return candidate;
}

function sanitizeMediaPayload(media) {
  if (!media || typeof media !== 'object') {
    return null;
  }

  const kind = media.kind === 'video' ? 'video' : 'image';
  const allowedPrefixes = kind === 'video' ? ['video/'] : ['image/'];
  const dataUrl = sanitizeDataUrl(media.dataUrl, allowedPrefixes, MAX_MEDIA_BYTES);

  if (!dataUrl) {
    return null;
  }

  return {
    kind,
    fileName: sanitizeText(media.fileName, 80),
    mimeType: sanitizeText(media.mimeType, 80),
    dataUrl,
    sizeBytes: estimateDataUrlBytes(dataUrl),
  };
}

function sanitizeRegistration(registration) {
  if (!registration) {
    return null;
  }

  return {
    ...registration,
    name: sanitizeText(registration.name, 24),
    bio: sanitizeText(registration.bio, MAX_PROFILE_BIO_LENGTH),
    avatarDataUrl: sanitizeDataUrl(registration.avatarDataUrl, ['image/'], MAX_AVATAR_BYTES),
  };
}

function buildProfilePayload(registration) {
  if (!registration) {
    return null;
  }

  return {
    phone: registration.phone,
    name: registration.name,
    bio: registration.bio || '',
    avatarDataUrl: registration.avatarDataUrl || '',
    registeredAt: registration.registeredAt,
    updatedAt: registration.updatedAt,
  };
}

function sendJson(socket, payload) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function getUsersPayload() {
  return Array.from(clients.values()).map((client) => ({
    id: client.id,
    name: client.name,
    deviceLabel: client.deviceLabel,
    phoneMasked: client.phoneMasked,
    joinedAt: client.joinedAt,
  }));
}

function maskPhone(phone) {
  if (!phone) {
    return '';
  }

  const prefix = phone.startsWith('+') ? '+' : '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) {
    return phone;
  }

  return `${prefix}${digits.slice(0, digits.length - 4).replace(/\d/g, '•')}${digits.slice(-4)}`;
}

function broadcast(payload) {
  for (const socket of clients.keys()) {
    sendJson(socket, payload);
  }
}

function broadcastUsers() {
  broadcast({ type: 'users', users: getUsersPayload() });
}

function broadcastSystem(text) {
  const systemMessage = {
    id: `system-${Date.now()}`,
    type: 'system',
    text,
    createdAt: new Date().toISOString(),
  };

  messages.push(systemMessage);
  if (messages.length > 100) {
    messages.shift();
  }

  broadcast({ type: 'message', message: systemMessage });
}

wss.on('connection', (socket) => {
  if (clients.size >= MAX_USERS) {
    sendJson(socket, {
      type: 'error',
      message: `Чат заполнен. Максимум участников: ${MAX_USERS}.`,
    });
    socket.close(1008, 'Room is full');
    return;
  }

  const client = {
    id: nextUserId++,
    name: '',
    phone: '',
    deviceLabel: '',
    phoneMasked: '',
    joinedAt: new Date().toISOString(),
  };

  socket.on('message', (rawData) => {
    let payload;

    try {
      payload = JSON.parse(String(rawData));
    } catch {
      sendJson(socket, { type: 'error', message: 'Некорректный формат данных.' });
      return;
    }

    if (payload.type === 'join') {
      const requestedPhone = normalizePhone(payload.phone);
      const requestedName = sanitizeText(payload.name, 24);
      const requestedDeviceLabel = sanitizeText(payload.deviceLabel, 20);
      const authAction = getAuthAction(payload.authAction);

      if (!requestedPhone) {
        sendJson(socket, { type: 'error', message: 'Введите корректный номер телефона.' });
        return;
      }

      const existingRegistration = getRegistrationByPhone(requestedPhone);
      let registration;

      if (authAction === 'register') {
        if (existingRegistration) {
          sendJson(socket, { type: 'error', message: 'Аккаунт с этим номером уже есть. Используйте вход.' });
          return;
        }

        if (!requestedName) {
          sendJson(socket, { type: 'error', message: 'Для регистрации укажите имя.' });
          return;
        }

        registration = upsertRegistration(requestedPhone, requestedName);
      } else {
        if (!existingRegistration) {
          sendJson(socket, { type: 'error', message: 'Аккаунт с этим номером не найден. Сначала зарегистрируйтесь.' });
          return;
        }

        registration = existingRegistration;
      }

      client.name = registration.name;
      client.phone = registration.phone;
      client.deviceLabel = requestedDeviceLabel;
      client.phoneMasked = maskPhone(registration.phone);
      clients.set(socket, client);

      sendJson(socket, {
        type: 'ready',
        self: client,
        users: getUsersPayload(),
        messages,
        maxUsers: MAX_USERS,
        registration: buildProfilePayload(registration),
      });

      broadcastUsers();
      broadcastSystem(`${client.name} присоединился к чату.`);
      return;
    }

    if (!clients.has(socket)) {
      sendJson(socket, { type: 'error', message: 'Сначала войдите в чат.' });
      return;
    }

    if (payload.type === 'message') {
      const text = sanitizeText(payload.text, MAX_MESSAGE_LENGTH);
      const media = sanitizeMediaPayload(payload.media);

      if (!text && !media) {
        sendJson(socket, { type: 'error', message: 'Пустое сообщение не отправляется.' });
        return;
      }

      if (payload.media && !media) {
        sendJson(socket, { type: 'error', message: 'Не удалось загрузить файл. Проверьте тип и размер.' });
        return;
      }

      const message = {
        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        type: 'user',
        text,
        media,
        authorId: client.id,
        authorName: client.name,
        createdAt: new Date().toISOString(),
      };

      messages.push(message);
      if (messages.length > 100) {
        messages.shift();
      }

      broadcast({ type: 'message', message });
      return;
    }

    if (payload.type === 'rename') {
      const newName = sanitizeText(payload.name, 24);

      if (!newName) {
        sendJson(socket, { type: 'error', message: 'Введите новый никнейм.' });
        return;
      }

      const oldName = client.name;
      if (newName === oldName) {
        sendJson(socket, { type: 'error', message: 'Это уже ваш текущий никнейм.' });
        return;
      }

      const registration = renameRegistration(client.phone, newName);
      if (!registration) {
        sendJson(socket, { type: 'error', message: 'Профиль не найден. Перезайдите в чат.' });
        return;
      }

      for (const [activeSocket, activeClient] of clients.entries()) {
        if (activeClient.phone !== client.phone) {
          continue;
        }

        activeClient.name = registration.name;
        sendJson(activeSocket, {
          type: 'profile-updated',
          self: activeClient,
          registration: buildProfilePayload(registration),
        });
      }

      broadcastUsers();
      broadcastSystem(`${oldName} сменил никнейм на ${registration.name}.`);
      return;
    }

    if (payload.type === 'update-profile') {
      const oldName = client.name;
      const updateResult = updateRegistrationProfile(client.phone, payload.profile || {});

      if (!updateResult) {
        sendJson(socket, { type: 'error', message: 'Профиль не найден. Перезайдите в чат.' });
        return;
      }

      if (updateResult.error) {
        sendJson(socket, { type: 'error', message: updateResult.error });
        return;
      }

      const { registration } = updateResult;
      for (const [activeSocket, activeClient] of clients.entries()) {
        if (activeClient.phone !== client.phone) {
          continue;
        }

        activeClient.name = registration.name;
        sendJson(activeSocket, {
          type: 'profile-updated',
          self: activeClient,
          registration: buildProfilePayload(registration),
        });
      }

      broadcastUsers();
      if (oldName !== registration.name) {
        broadcastSystem(`${oldName} обновил профиль: новый никнейм ${registration.name}.`);
      }
      return;
    }
  });

  socket.on('close', () => {
    if (!clients.has(socket)) {
      return;
    }

    const disconnectedClient = clients.get(socket);
    clients.delete(socket);

    broadcastUsers();
    broadcastSystem(`${disconnectedClient.name} вышел из чата.`);
  });
});

server.listen(PORT, () => {
  console.log(`Messenger started on http://localhost:${PORT}`);
});