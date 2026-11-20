import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_USERS = 20;

export function createStore(platformDir) {
  fs.mkdirSync(platformDir, { recursive: true });
  const usersPath = path.join(platformDir, 'users.json');
  const sessionsPath = path.join(platformDir, 'sessions.json');

  function readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      throw error;
    }
  }

  function writeJson(file, value) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  }

  const users = readJson(usersPath, { version: 1, users: [] });
  const sessions = readJson(sessionsPath, { version: 1, sessions: {} });

  function saveUsers() {
    writeJson(usersPath, users);
  }
  function saveSessions() {
    writeJson(sessionsPath, sessions);
  }

  return {
    usersPath,
    allUsers: () => users.users,
    gameUsers: () => users.users.filter((u) => u.role === 'user'),
    findUser: (id) => users.users.find((u) => u.id === id) ?? null,
    findByName: (username) => users.users.find((u) => u.username === username) ?? null,
    addUser(user) {
      if (users.users.some((u) => u.username === user.username)) {
        throw Object.assign(new Error('用户名已存在'), { code: 'DUPLICATE_NAME' });
      }
      if (user.role === 'user' && users.users.filter((u) => u.role === 'user').length >= MAX_USERS) {
        throw Object.assign(new Error(`平台用户已达上限 ${MAX_USERS}`), { code: 'USER_LIMIT' });
      }
      users.users.push(user);
      saveUsers();
      return user;
    },
    updateUser(id, patch) {
      const user = users.users.find((u) => u.id === id);
      if (!user) return null;
      Object.assign(user, patch);
      saveUsers();
      return user;
    },
    removeUser(id) {
      const index = users.users.findIndex((u) => u.id === id);
      if (index < 0) return false;
      users.users.splice(index, 1);
      for (const [token, session] of Object.entries(sessions.sessions)) {
        if (session.uid === id) delete sessions.sessions[token];
      }
      saveUsers();
      saveSessions();
      return true;
    },
    newId: () => crypto.randomUUID().slice(0, 8),
    getSession: (token) => sessions.sessions[token] ?? null,
    putSession(token, session) {
      sessions.sessions[token] = session;
      saveSessions();
    },
    dropSession(token) {
      delete sessions.sessions[token];
      saveSessions();
    },
    dropUserSessions(uid) {
      for (const [token, session] of Object.entries(sessions.sessions)) {
        if (session.uid === uid) delete sessions.sessions[token];
      }
      saveSessions();
    },
    pruneSessions(now = Date.now()) {
      let changed = false;
      for (const [token, session] of Object.entries(sessions.sessions)) {
        if (session.expiresAt <= now) {
          delete sessions.sessions[token];
          changed = true;
        }
      }
      if (changed) saveSessions();
    },
  };
}